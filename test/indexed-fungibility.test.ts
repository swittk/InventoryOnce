import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod, InventoryDeficitPolicy, InventoryFungibilityReservationEffectKind, InventoryStockWhereaboutsState,
  createInventoryOnce, defineInventoryCatalog, defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem, parseQuantity, planInventoryFungibilityAllocation, scalarInventoryMeasurements, stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryReservationQuerySelection } from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

/** A tiny substitution pool with separate cargo and unrelated warehouse definitions. */
function definitions() {
  const first = defineScalarInventoryItem({ itemId: "first", revisionId: "first-v1", axisId: "pieces", unit: "piece" });
  const second = defineScalarInventoryItem({ itemId: "second", revisionId: "second-v1", axisId: "pieces", unit: "piece" });
  const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
  const unrelated = defineScalarInventoryItem({ itemId: "unrelated", revisionId: "unrelated-v1", axisId: "pieces", unit: "piece" });
  const pool = defineScalarInventoryFungibilityPool({ poolId: "pool", revisionId: "pool-v1", basisAxisId: "equivalent", basisUnit: "equivalent", members: [{ item: first }, { item: second }] });
  return defineInventoryCatalog({ itemRevisions: [first, second, cargo, unrelated],
    activeItemRevisionIds: { first: first.revisionId, second: second.revisionId, cargo: cargo.revisionId, unrelated: unrelated.revisionId },
    fungibilityRevisions: [pool], activeFungibilityRevisionIds: { pool: pool.revisionId } });
}

describe("scoped fungibility dependency capture", () => {
  it.each(["native", "canonical", "retry"] as const)("captures implicit preview time after the accepted %s head", async (route) => {
    const backing = createInMemoryInventoryDurableStorage();
    const writer = createInventoryOnce({
      /** Real retained pool definitions. */
      catalog: definitions(),
      /** Publish the peer hold independently of the preview wrapper. */
      storage: backing,
      /** The peer publication occurs between the two preview clock values. */
      clock: clockAt(time2),
    });
    await writer.stock.receive({
      /** Supply the only available member unit. */
      operationId: "preview-cut-stock",
      /** Receipt precedes all preview cuts. */
      occurredAtEpochMs: time0,
      /** Exact first pool member at its direct placement. */
      to: { itemId: "first", placementNodeId: "store" },
      /** A one-piece hold consumes the complete supply. */
      amount: stockAmount("1", "piece"),
    });
    /** Current time advances when the interleaved real publication completes. */
    let now = time1;
    let published = false;
    /** Publish one valid peer hold before capture, or during the first native attempt. */
    async function publishHold(): Promise<void> {
      if (published) return;
      published = true;
      await writer.reservations.reserve({
        /** Stable identity of the interleaved public command. */
        operationId: "preview-cut-reserve",
        /** Retain the entire received member supply. */
        reservationId: "preview-cut-claim",
        /** The exact immutable member revision. */
        itemRevisionId: "first-v1",
        /** The hold is later than the initial preview clock sample. */
        createdAtEpochMs: time2,
        /** Select the actual received row. */
        selector: { itemId: "first", placementNodeIds: ["store"] },
        /** Hold the only piece. */
        requested: parseQuantity("1", "piece"),
      });
      now = time3;
    }
    const adapter = route === "canonical" ? canonicalForwardingStorage(backing) : backing;
    const storage = new Proxy(adapter, {
      /** Interleave through ordinary asynchronous adapter reads while preserving every advertised capability. */
      get(target, property) {
        if (route === "native" && property === "withInventoryReadSnapshot")
          return async (read: Parameters<typeof backing.withInventoryReadSnapshot>[0]) => {
            // Publish immediately before the adapter captures its head and samples preview time.
            await publishHold();
            return backing.withInventoryReadSnapshot(read);
          };
        if (route === "canonical" && property === "readWorld") return async () => {
          await publishHold();
          return backing.readWorld();
        };
        if (route === "retry" && property === "querySegmentedReservations") return async (query: Parameters<typeof backing.querySegmentedReservations>[0]) => {
          await publishHold();
          return backing.querySegmentedReservations(query);
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const inventory = createInventoryOnce({
      /** Reopen the real retained catalogue through the selected storage route. */
      storage,
      /** Each native attempt must resolve its own omitted current time. */
      clock: { nowEpochMs: () => now },
    });
    const request = {
      /** Exact published substitution definition. */
      fungibilityRevisionId: "pool-v1",
      /** The held unit cannot satisfy this request. */
      requested: parseQuantity("1", "equivalent"),
      /** Preserve the ordinary FIFO selection policy. */
      method: InventoryAllocationMethod.Fifo,
    };
    const readWorld = vi.spyOn(backing, "readWorld");
    try {
      const plan = await inventory.fungibility.plan(request);
      expect(published).toBe(true);
      expect(plan.shortfall).toEqual(parseQuantity("1", "equivalent"));
      /** Explicit historical physical time still supplies the default historical claim cut. */
      expect((await inventory.fungibility.plan({ ...request, atEpochMs: time1 })).shortfall).toEqual(parseQuantity("0", "equivalent"));
      /** An explicit historical claim cut stays independent of the current physical clock. */
      expect((await inventory.fungibility.plan({ ...request, reservationAtEpochMs: time1 })).shortfall).toEqual(parseQuantity("0", "equivalent"));
      if (route !== "canonical") expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
  });

  it("preserves fungibility preview failure when the diagnostic head read fails", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      /** Real two-member substitution catalogue. */
      catalog: definitions(),
      /** Native readers may fail independently. */
      storage,
      /** All fixture facts precede this current preview. */
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      /** Establish actual eligible member stock. */
      operationId: "diagnostic-fungibility-stock",
      /** Receipt precedes the preview. */
      occurredAtEpochMs: time0,
      /** Exact supplied member and physical placement. */
      to: {
        /** First retained pool member. */
        itemId: "first",
        /** Ordinary direct placement. */
        placementNodeId: "store",
      },
      /** Real supply covers the supported request. */
      amount: stockAmount("1", "piece"),
    });

    /** Retain the accepted publication before a dependency read fails. */
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Selected dependency read failed.");
    const probeError = new Error("Diagnostic publication head failed.");
    /** Only the head probe after dependency failure rejects. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
      if (dependencyFailed) { diagnosticReads += 1; throw probeError; }
      return readHead();
    });
    const dependency = vi.spyOn(storage, "querySegmentedReservations").mockImplementation(() => {
      dependencyFailed = true;
      throw planningError;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(inventory.fungibility.plan({
        /** Published substitution definition. */
        fungibilityRevisionId: "pool-v1",
        /** One complete equivalent from actual supply. */
        requested: parseQuantity("1", "equivalent"),
        /** Normal deterministic allocation policy. */
        method: InventoryAllocationMethod.Fifo,
        /** Read after the receipt. */
        atEpochMs: time2,
      })).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); head.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
  });

  /** Both preview routes exclude publicly detached carriers before ordinary depletion selection. */
  it.each([false, true])("excludes publicly detached serial carriers from ordinary preview (hasChild=%s)", async (hasChild) => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      /** Keep the serial and its safe peer in one exact pool member. */
      catalog,
      /** Exercise indexed storage after establishing the canonical reference. */
      storage: backing,
      /** Every fixture fact precedes this clock. */
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      /** Public intake starts at a known placement. */
      operationId: "unplaced-carrier",
      /** Make the serial older than the placed peer. */
      occurredAtEpochMs: time0,
      /** Select the serial that will be detached. */
      to: {
        /** First member of the substitution pool. */
        itemId: "first",
        /** Physical identity retained through detachment. */
        serialId: "carrier",
        /** Required current direct placement for intake. */
        placementNodeId: "store",
      },
      /** One indivisible serial is physically present. */
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.define({
      /** Bind the received serial through the public owner. */
      operationId: "bind-unplaced-carrier",
      /** The binding follows receipt. */
      occurredAtEpochMs: time0 + 1,
      /** Retained node identity of the serial. */
      nodeId: "carrier",
      /** Allow the nonempty control to attach a child. */
      placementNode: {
        /** This carrier accepts physical children. */
        acceptsPlacement: true,
        /** Exact serial-to-node binding. */
        embodiedBy: {
          /** Item owning the physical serial. */
          itemId: "first",
          /** Serial supplied by the preceding receipt. */
          serialId: "carrier",
        },
      },
    });
    await inventory.placement.unplace({
      /** Produce unplaced positive stock through its supported lifecycle. */
      operationId: "detach-carrier",
      /** Detach before receiving the alternative. */
      occurredAtEpochMs: time0 + 2,
      /** Unplace the actual embodied node. */
      nodeId: "carrier",
      /** Preserve optimistic parent intent. */
      expectedParent: "store",
    });
    /** Both controls retain this exact positive detached row throughout preview. */
    const serial = await backing.readPositionSegment().positivePositionBySerial("first", "carrier");
    expect(serial?.key.placementNodeId).toBeUndefined();
    expect(serial?.key.whereaboutsState).toBe(InventoryStockWhereaboutsState.Detached);
    expect(serial?.key.lastPlacementNodeId).toBe("store");
    expect(serial?.key.detachedAtEpochMs).toBe(time0 + 2);
    expect(serial?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    await inventory.stock.receive({
      /** The placed peer keeps the same member eligible for ordinary allocation. */
      operationId: "placed-alternative",
      /** A later eligible row must win over the older detached serial. */
      occurredAtEpochMs: time1,
      /** Ordinary stock remains at a known direct placement. */
      to: {
        /** Match the detached serial's member family. */
        itemId: "first",
        /** Authored safe allocation position. */
        placementNodeId: "store",
      },
      /** Supply the complete one-piece request. */
      amount: stockAmount("1", "piece"),
    });
    if (hasChild) await inventory.placement.move({
      /** Make the bound node nonempty without changing member balances. */
      operationId: "attach-child",
      /** The child exists before preview. */
      occurredAtEpochMs: time1,
      /** A real implicit child prohibits retirement. */
      nodeId: "child",
      /** Attach it to the detached carrier. */
      into: "carrier",
    });
    /** Preview must not publish or retire stock. */
    const head = backing.readSegmentedStockHead();
    /** Reference planning consumes the same supported history as indexed planning. */
    const world = await backing.readWorld();
    const request = {
      /** Retain the exact two-member substitution rule. */
      fungibilityRevisionId: "pool-v1",
      /** One eligible piece supplies one equivalent. */
      requested: parseQuantity("1", "equivalent"),
      /** The older detached serial must remain ineligible under FIFO. */
      method: InventoryAllocationMethod.Fifo,
      /** Inspect after all fixture facts. */
      atEpochMs: time2,
    };
    const expected = planInventoryFungibilityAllocation({
      /** Resolve the same exact member revisions. */
      catalog,
      /** Use the complete reference state only for the independent oracle. */
      world,
      /** Apply the same ordinary allocation request to both routes. */
      ...request,
    });
    expect(expected.shortfall).toEqual(parseQuantity("0", "equivalent"));
    expect(expected.lines).toHaveLength(1);
    expect(expected.lines[0]?.position).toEqual({
      /** The safe peer belongs to the same member as the detached serial. */
      itemId: "first",
      /** No revision substitution is needed. */
      itemRevisionId: "first-v1",
      /** Both empty and nonempty controls select the placed peer. */
      placementNodeId: "store",
    });
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Unplaced serial preview requested the world."));
    try {
      expect(await inventory.fungibility.plan(request)).toEqual(expected);
      expect(backing.readSegmentedStockHead()).toEqual(head);
      expect(backing.readSegmentedPlacementNode("carrier")?.retiredByEventId).toBeUndefined();
      expect(await backing.readPositionSegment().positivePositionBySerial("first", "carrier")).toEqual(serial);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
  });

  /** Positive siblings do not expand claim discovery; actual signed debt must still reach their remote backing. */
  it.each([false, true])("keeps fungibility claim discovery inside the selected lot unless debt connects it (debt=%s)", async (debt) => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({
      /** Produce both the selected lot and the other claim's real backing. */
      operationId: "member-scope-stock",
      /** All physical capacity predates the claim. */
      occurredAtEpochMs: time0,
      /** L2 spans two placements while L1 is restricted to A. */
      lines: [
        { to: { itemId: "first", placementNodeId: "A", lotId: "L1" }, amount: stockAmount("3", "piece") },
        { to: { itemId: "first", placementNodeId: "A", lotId: "L2" }, amount: stockAmount("2", "piece") },
        { to: { itemId: "first", placementNodeId: "B", lotId: "L2" }, amount: stockAmount("2", "piece") },
      ],
    });
    await inventory.reservations.reserve({
      /** Admit a genuine claim that can extend discovery from A to B. */
      operationId: "member-scope-reserve",
      /** The member's selected L1 query must not follow this claim without debt. */
      reservationId: "other-lot",
      /** Keep the claim within the first fungibility member. */
      itemRevisionId: "first-v1",
      /** Only L2 stock at A or B can satisfy its demand. */
      selector: { itemId: "first", placementNodeIds: ["A", "B"], lotIds: ["L2"] },
      /** Admission needs stock from both placements. */
      requested: parseQuantity("3", "piece"),
      /** Retain this scope before the optional physical loss. */
      createdAtEpochMs: time1,
    });
    if (debt) await inventory.stock.issue({
      /** Actual excess loss creates a legitimate same-placement debt bridge. */
      operationId: "member-scope-loss",
      /** Keep the original claim active while recording physical truth. */
      occurredAtEpochMs: time2,
      /** The signed L2 row shares the selected L1 direct pool. */
      from: { itemId: "first", placementNodeId: "A", lotId: "L2" },
      /** Two received pieces followed by three issued pieces leave one piece of debt. */
      amount: stockAmount("3", "piece"),
    });
    /** Public request restricts the member scope to L1 at A. */
    const request = {
      /** Select the exact retained substitution pool. */
      fungibilityRevisionId: "pool-v1",
      /** One basis unit is sufficient to exercise selected availability. */
      requested: parseQuantity("1", "equivalent"),
      /** Preserve the ordinary FIFO allocation policy. */
      method: InventoryAllocationMethod.Fifo,
      /** Other lot claims are relevant only through genuine debt. */
      scope: { placementNodeIds: ["A"], lotIds: ["L1"] },
      /** All lifecycle and physical facts are visible. */
      atEpochMs: time3,
    };
    const expected = planInventoryFungibilityAllocation({ catalog, world: await backing.readWorld(), ...request });
    /** Capture actual source pool calls without changing returned stock or claims. */
    const readPool = backing.readSegmentedStockPool.bind(backing);
    /** Retain each actual returned pool so an item-wide selector cannot hide remote stock acquisition. */
    const returnedPools: ReturnType<typeof backing.readSegmentedStockPool>[] = [];
    const pools = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation(
      /** Preserve both the reader's genuine rows and its observable query arguments. */
      (input) => {
        const result = readPool(input);
        returnedPools.push(result);
        return result;
      },
    );
    /** Keep complete matching dependencies distinct from the intentional bounded broad-presence diagnostic. */
    const claimReads: {
      /** The default is the complete Matching recipe. */
      readonly selection: InventoryReservationQuerySelection;
      /** Preserve exact returned claim identities without changing the underlying immutable rows. */
      readonly reservationIds: readonly string[];
    }[] = [];
    const query = backing.querySegmentedReservations.bind(backing);
    const claims = vi.spyOn(backing, "querySegmentedReservations").mockImplementation((input) => {
      const result = query(input);
      claimReads.push({ selection: input.selection ?? InventoryReservationQuerySelection.Matching,
        reservationIds: result.operations.map(({ reservationId }) => reservationId) });
      return result;
    });
    const world = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Scoped fungibility requested the complete world."));
    try {
      expect(await inventory.fungibility.plan(request)).toEqual(expected);
      const remote = pools.mock.calls.some(
        /** Only an actual L2 dependency should acquire the remote B pool. */
        ([input]) => input.selector.placementNodeIds?.includes("B") === true,
      );
      expect(remote).toBe(debt);
      expect(claimReads.some(({ selection }) => selection === InventoryReservationQuerySelection.Matching)).toBe(true);
      expect(claimReads.some(({ selection, reservationIds }) =>
        selection === InventoryReservationQuerySelection.Matching && reservationIds.includes("other-lot"))).toBe(debt);
      /** This diagnostic deliberately reports broad presence even when its claim is outside the selected lot. */
      expect(claimReads.some(({ selection, reservationIds }) =>
        selection === InventoryReservationQuerySelection.BroadRepresentatives && reservationIds.includes("other-lot"))).toBe(true);
      console.info("fungibility claim query recipes", JSON.stringify({ debt, claimReads }));
      if (!debt) {
        for (const pool of returnedPools) {
          expect(pool.positions.some((row) => row.position.key.placementNodeId === "B")).toBe(false);
        }
      }
      expect(world).not.toHaveBeenCalled();
    } finally {
      pools.mockRestore();
      claims.mockRestore();
      world.mockRestore();
    }
  });

  it("keeps each historical claim cut separate after a later rebind and release", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    /** Publish real lifecycle facts in chronological order before reopening historical previews. */
    let now = time0;
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: { nowEpochMs: () => now } });
    await inventory.stock.receiveMany({ operationId: "cut-stock", occurredAtEpochMs: now, lines: [
      { to: { itemId: "first", placementNodeId: "A" }, amount: stockAmount("1", "piece") },
      { to: { itemId: "first", placementNodeId: "B" }, amount: stockAmount("1", "piece") },
    ] });
    now = time1;
    await inventory.reservations.reserve({ operationId: "cut-reserve", reservationId: "cut-claim", itemRevisionId: "first-v1",
      createdAtEpochMs: now, selector: { itemId: "first", placementNodeIds: ["A", "B"] }, requested: parseQuantity("1", "piece") });
    /** Bind through the public owner so each cut has a conformant immutable lifecycle operation. */
    const bind = (placementNodeId: string, operationId: string) => inventory.reservations.allocate({
      operationId, reservationId: "cut-claim", occurredAtEpochMs: now,
      allocations: [{ position: { itemId: "first", itemRevisionId: "first-v1", placementNodeId }, quantity: parseQuantity("1", "piece") }],
    });
    await bind("A", "cut-bind-A");
    now = time2;
    await bind("B", "cut-bind-B");
    now = time3;
    await inventory.reservations.release({ operationId: "cut-release", reservationId: "cut-claim", occurredAtEpochMs: now });
    /** The temporal index correctly proves absence at A after the rebind, even before the release. */
    const atPosition = (placementNodeId: string, atEpochMs: number) => backing.querySegmentedReservations({
      positions: [{ position: { itemId: "first", itemRevisionId: "first-v1", placementNodeId }, ancestry: [placementNodeId] }], atEpochMs,
    }).operations.map((operation) => operation.operationId);
    expect(atPosition("A", time1)).toEqual(["cut-bind-A"]);
    expect(atPosition("A", time2)).toEqual([]);
    expect(atPosition("B", time2)).toEqual(["cut-bind-B"]);
    expect(atPosition("B", time3)).toEqual([]);
    const world = await backing.readWorld();
    const reopened = createInventoryOnce({ storage: backing, clock: { nowEpochMs: () => now } });
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Historical claim cuts requested the world."));
    /** Independent physical and claim cuts with an authored one-piece shortfall oracle. */
    const cases: readonly {
      /** Direct stock placement queried by the preview. */
      readonly placementNodeId: string;
      /** Physical eligibility time for lot and placement use-by, independent of the retained claim cut. */
      readonly atEpochMs: number;
      /** Claim cut selecting the old binding, rebound binding, or released state. */
      readonly reservationAtEpochMs: number;
      /** Exact unmet quantity in the fungibility pool basis. */
      readonly shortfall: string;
    }[] = [
      { placementNodeId: "A", atEpochMs: time1, reservationAtEpochMs: time1, shortfall: "1" },
      { placementNodeId: "A", atEpochMs: time1, reservationAtEpochMs: time2, shortfall: "0" },
      { placementNodeId: "B", atEpochMs: time1, reservationAtEpochMs: time2, shortfall: "1" },
      // The last B binding must disappear at its release cut without changing the physical cut.
      { placementNodeId: "B", atEpochMs: time1, reservationAtEpochMs: time3, shortfall: "0" },
      { placementNodeId: "B", atEpochMs: time1, reservationAtEpochMs: time1, shortfall: "0" },
      { placementNodeId: "A", atEpochMs: time2, reservationAtEpochMs: time1, shortfall: "1" },
      { placementNodeId: "A", atEpochMs: time3, reservationAtEpochMs: time3, shortfall: "0" },
    ];
    for (const { placementNodeId, atEpochMs, reservationAtEpochMs, shortfall } of cases) {
      const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"),
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: [placementNodeId] }, atEpochMs, reservationAtEpochMs };
      const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
      expect(expected.shortfall).toEqual(parseQuantity(shortfall, "equivalent"));
      expect(await reopened.fungibility.plan(request)).toEqual(expected);
    }
    /** Hold the old A claim cut fixed while observing a real physical publication and expiry boundary. */
    const fixedClaimRequest = {
      /** Keep the same exact two-member substitution rule as the historical controls. */
      fungibilityRevisionId: "pool-v1",
      /** One available piece must remain after the historical A hold. */
      requested: parseQuantity("1", "equivalent"),
      /** Preserve the existing FIFO allocation route. */
      method: InventoryAllocationMethod.Fifo,
      /** Restrict both sides of the publication comparison to the same A pool. */
      scope: {
        /** The original time1 claim holds A's only piece. */
        placementNodeIds: ["A"],
      },
      /** Evaluate physical eligibility before the added lot's real expiry boundary. */
      atEpochMs: time2,
      /** Later rebind and release facts must not replace this historical A hold. */
      reservationAtEpochMs: time1,
    };
    /** Before the new receipt, the published A pool contains only its historically held piece. */
    const beforeSupply = planInventoryFungibilityAllocation({
      /** Original exact member definitions used by both routes. */
      catalog,
      /** Original published stock and complete retained claim history. */
      world,
      ...fixedClaimRequest,
    });
    expect(beforeSupply.shortfall).toEqual(parseQuantity("1", "equivalent"));
    expect(await reopened.fungibility.plan(fixedClaimRequest)).toEqual(beforeSupply);
    await inventory.stock.receive({
      /** Add real selected stock only after observing the original publication. */
      operationId: "cut-later-A-stock",
      /** The extra supply occurs after the fixed time1 claim cut. */
      occurredAtEpochMs: time2,
      /** A distinct lot makes physical eligibility independently observable at expiry. */
      to: {
        /** Same fungibility member as the historical A allocation. */
        itemId: "first",
        /** Keep the added supply inside the selected direct placement. */
        placementNodeId: "A",
        /** Separate the new free piece from the original exactly allocated row. */
        lotId: "cut-later-A-lot",
      },
      /** One added piece satisfies the request while preserving the original one-piece hold. */
      amount: stockAmount("1", "piece"),
      /** Publish expiry through the supported public receipt metadata contract. */
      lot: {
        /** The new piece is usable at time2 and expired at time3. */
        expiresAtEpochMs: time3,
      },
    });
    /** The new physical publication supplies the request under the unchanged historical claim cut. */
    const afterSupply = await reopened.fungibility.plan(fixedClaimRequest);
    expect(afterSupply.shortfall).toEqual(parseQuantity("0", "equivalent"));
    /** Change only physical eligibility time; the A hold remains frozen at time1. */
    const expiredRequest = {
      ...fixedClaimRequest,
      /** Reach the exact use-by boundary of the newly published free piece. */
      atEpochMs: time3,
    };
    /** A planner using reservationAtEpochMs for physical expiry would incorrectly keep this piece usable. */
    const afterExpiry = await reopened.fungibility.plan(expiredRequest);
    expect(afterExpiry.shortfall).toEqual(parseQuantity("1", "equivalent"));
    expect(readWorld).not.toHaveBeenCalled();
    readWorld.mockRestore();
    /** Explicit canonical materialization independently verifies both native results after the no-world checks. */
    const publishedWorld = await backing.readWorld();
    expect(afterSupply).toEqual(planInventoryFungibilityAllocation({
      /** Retain the same immutable member definitions as the native previews. */
      catalog,
      /** Compare against the actual post-receipt publication, without reconstructing fictional historical stock. */
      world: publishedWorld,
      ...fixedClaimRequest,
    }));
    expect(afterExpiry).toEqual(planInventoryFungibilityAllocation({
      /** Both oracle previews use the same unchanged member definitions. */
      catalog,
      /** The expiry comparison changes authority time within this one real publication. */
      world: publishedWorld,
      ...expiredRequest,
    }));
  });

  it("retains revision-wide broad presence without adding unrelated claims to the selected pool", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    let now = time0;
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: { nowEpochMs: () => now } });
    await inventory.stock.receiveMany({ operationId: "broad-stock", occurredAtEpochMs: now, lines: [
      { to: { itemId: "first", placementNodeId: "A" }, amount: stockAmount("1", "piece") },
      { to: { itemId: "first", placementNodeId: "B" }, amount: stockAmount("1", "piece") },
    ] });
    now = time1;
    await inventory.reservations.reserve({ operationId: "broad-reserve", reservationId: "broad-B", itemRevisionId: "first-v1",
      selector: { itemId: "first", placementNodeIds: ["B"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: now });
    now = time2;
    await inventory.reservations.release({ operationId: "broad-release", reservationId: "broad-B", occurredAtEpochMs: now });
    const world = await backing.readWorld();
    const readPool = backing.readSegmentedStockPool.bind(backing);
    const pools = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation((input) => {
      const pool = readPool(input);
      for (const row of pool.positions) expect(row.position.key.placementNodeId).toBe("A");
      return pool;
    });
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Broad diagnostic requested the world."));
    const reopened = createInventoryOnce({ storage: backing, clock: clockAt(time3) });
    for (const [reservationAtEpochMs, present] of [[time1, true], [time2, false], [time3, false]] as const) {
      const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"),
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["A"] }, atEpochMs: time3, reservationAtEpochMs };
      const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
      expect(expected.unallocatedReservationsPresent).toBe(present);
      expect(expected.shortfall).toEqual(parseQuantity("0", "equivalent"));
      expect(await reopened.fungibility.plan(request)).toEqual(expected);
    }
    expect(pools).toHaveBeenCalled();
    expect(readWorld).not.toHaveBeenCalled();
  });
  it("preserves complete local claim competition without reading unrelated warehouse pools or a world", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    /** Each seed names one exact item and its complete piece quantity. */
    type StockSeed = readonly [
      /** Stable item identity selected by this receipt. */
      itemId: string,
      /** Exact piece quantity supplied for the same receipt. */
      amount: string,
    ];
    const seeds: readonly StockSeed[] = [["first", "4"], ["second", "3"], ["unrelated", "1"]];
    for (const [itemId, amount] of seeds) {
      await inventory.stock.receive({ operationId: `receive-${itemId}`, occurredAtEpochMs: itemId === "first" ? time0 : time1,
        to: { itemId, placementNodeId: itemId === "unrelated" ? "elsewhere" : "store" }, amount: stockAmount(amount, "piece") });
    }
    await inventory.reservations.reserve({ operationId: "hold-first", reservationId: "first-claim", itemRevisionId: "first-v1",
      createdAtEpochMs: time1, selector: { itemId: "first", placementNodeIds: ["store"] }, requested: parseQuantity("2", "piece") });
    await inventory.reservations.reserve({ operationId: "hold-unrelated", reservationId: "unrelated-claim", itemRevisionId: "unrelated-v1",
      createdAtEpochMs: time1, selector: { itemId: "unrelated", placementNodeIds: ["elsewhere"] }, requested: parseQuantity("1", "piece") });
    await inventory.stock.issue({ operationId: "unrelated-shortage", occurredAtEpochMs: time2,
      from: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    const world = await backing.readWorld();
    const request = {
      /** Immutable substitution rule shared by native and canonical planning. */
      fungibilityRevisionId: "pool-v1",
      /** Exact requested quantity in the pool's common basis. */
      requested: parseQuantity("3", "equivalent"),
      /** Prefer the oldest eligible physical stock. */
      method: InventoryAllocationMethod.Fifo,
      /** Restrict selected stock independently from dependency claim capture. */
      scope: { placementNodeIds: ["store"] },
      /** Evaluate logical claim activity at this planning instant. */
      atEpochMs: time3,
    };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    const readPool = backing.readSegmentedStockPool.bind(backing);
    const poolReads = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation((input) => {
      expect(input.itemRevisionId).not.toBe("unrelated-v1");
      return readPool(input);
    });
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const result = await inventory.fungibility.plan(request);
    expect(result).toEqual(expected);
    expect(result.shortfall).toEqual(parseQuantity("0", "equivalent"));
    const beforeHead = backing.readSegmentedStockHead();
    const firstClaim = await inventory.read.reservation("first-claim");
    expect(firstClaim).toBeDefined();
    const command = { ...request, operationId: "issue-selected", occurredAtEpochMs: time3 };
    const issued = await inventory.fungibility.issue(command);
    expect(issued.event.stockEffects.map(({ position }) => position.itemId)).toEqual(["first", "second"]);
    expect(issued.event.stockEffects.map(({ measurementsDelta }) => measurementsDelta.primary.quantity))
      .toEqual([parseQuantity("-2", "piece"), parseQuantity("-1", "piece")]);
    const committedHead = backing.readSegmentedStockHead();
    expect(committedHead.worldRevision).toBe(beforeHead.worldRevision + 1);
    for (const itemId of ["first", "second"]) {
      expect(await inventory.read.positions({ itemId })).toEqual([{
        key: { itemId, itemRevisionId: itemId + "-v1", placementNodeId: "store" },
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")),
      }]);
    }
    expect(await inventory.read.reservation("first-claim")).toEqual(firstClaim);
    expect(await inventory.fungibility.issue(command)).toEqual({ ...issued, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(committedHead);
    expect(readWorld).not.toHaveBeenCalled();
    expect(poolReads).toHaveBeenCalled();
  });

  it.each(["hierarchy", "expiry"])("retains %s cargo claims without reading unrelated carrier siblings", async (mode) => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    await inventory.placement.define({ operationId: "define-destination", occurredAtEpochMs: time0, nodeId: "destination",
      placementNode: { acceptsPlacement: true, ...(mode === "expiry" ? { useByEpochMs: time1 } : {}) } });
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "embody-carrier", occurredAtEpochMs: time0 + 1, from: { itemId: "first", placementNodeId: "store" },
      serialId: "carrier", amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    await inventory.stock.receive({ operationId: "receive-alternative", occurredAtEpochMs: time1, to: { itemId: "second", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "receive-cargo", occurredAtEpochMs: time1, to: { itemId: "cargo", placementNodeId: "carrier" }, amount: stockAmount("1", "piece") });
    const request = {
      /** Immutable substitution rule for the carrier and ordinary alternative. */
      fungibilityRevisionId: "pool-v1",
      /** Move one equivalent unit. */
      requested: parseQuantity("1", "equivalent"),
      /** Prefer the older carrier when claim protection permits it. */
      method: InventoryAllocationMethod.Fifo,
      /** Select only stock directly held in the source store. */
      scope: { placementNodeIds: ["store"] },
      /** Evaluate claim deadlines and destination use-by rules at the same instant. */
      atEpochMs: time2,
      /** Include the effect of moving every selected carrier's cargo on its claims. */
      reservationEffect: {
        /** This plan moves stock rather than consuming it. */
        kind: InventoryFungibilityReservationEffectKind.Transfer,
        /** Hypothetical destination for the selected carrier and its subtree. */
        toPlacementNodeId: "destination",
      },
    };
    /** Without a cargo claim, the same destination permits the older carrier. */
    const withoutClaim = await inventory.fungibility.plan(request);
    expect(withoutClaim.lines[0]?.position.itemId).toBe("first");
    await inventory.reservations.reserve({ operationId: "hold-cargo", reservationId: "cargo-claim", itemRevisionId: "cargo-v1", createdAtEpochMs: time1,
      selector: { itemId: "cargo", ...(mode === "hierarchy" ? { withinPlacementNodeIds: ["store"] } : {}) }, requested: parseQuantity("1", "piece") });
    const world = await backing.readWorld();

    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    expect(expected.lines[0]?.position.itemId).toBe("second");
    /** Read the current published topology again after each command instead of retaining a prior segment. */
    const readPlacement = backing.readPlacementSegment.bind(backing);
    /** Allow the selected carrier subtree; store/destination children would enumerate unrelated siblings. */
    const children = vi.fn((nodeId: string) => {
      if (nodeId === "store" || nodeId === "destination") throw new Error("Unrelated sibling scan");
    });
    vi.spyOn(backing, "readPlacementSegment").mockImplementation(
      /** Wrap only child enumeration on the reader returned for this acquisition. */
      () => {
        const placement = readPlacement();
        return {
          ...placement,
          /** Retain the sibling-scan trap while forwarding permitted reads to the current reader. */
          childNodeIds: (nodeId: string) => {
            children(nodeId);
            return placement.childNodeIds(nodeId);
          },
        };
      });
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const result = await inventory.fungibility.plan(request);
    expect(result).toEqual(expected);
    const command = { ...request, operationId: "move-selected", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
    const transferred = await inventory.fungibility.transfer(command);
    expect(transferred.event.stockEffects.map(({ position, measurementsDelta }) =>
      [position.itemId, position.placementNodeId, measurementsDelta.primary.quantity]))
      .toEqual([["second", "destination", parseQuantity("1", "piece")], ["second", "store", parseQuantity("-1", "piece")]]);
    expect(await readPlacement().ancestry("carrier")).toEqual(["carrier", "store"]);
    const committedHead = backing.readSegmentedStockHead();
    expect(await inventory.fungibility.transfer(command)).toEqual({ ...transferred, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(committedHead);
    expect(children).toHaveBeenCalledWith("carrier");
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("keeps negative direct cargo visible before choosing a retirement candidate", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "embody-carrier", occurredAtEpochMs: time0 + 1, from: { itemId: "first", placementNodeId: "store" },
      serialId: "carrier", amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    await inventory.stock.issue({ operationId: "record-cargo-deficit", occurredAtEpochMs: time1, from: { itemId: "cargo", placementNodeId: "carrier" }, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "receive-alternative", occurredAtEpochMs: time1, to: { itemId: "second", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    const world = await backing.readWorld();
    const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2 };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    expect(expected.lines[0]?.position.itemId).toBe("second");
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    expect(await inventory.fungibility.plan(request)).toEqual(expected);
    const command = { ...request, operationId: "scrap-selected", occurredAtEpochMs: time2, reason: "Discard eligible stock." };
    const scrapped = await inventory.fungibility.scrap(command);
    expect(scrapped.event.stockEffects.map(({ position }) => position.itemId)).toEqual(["second"]);
    expect(backing.readSegmentedPlacementNode("carrier")?.retiredByEventId).toBeUndefined();
    expect(backing.readSegmentedEmbodimentNodeId({ itemId: "first", serialId: "carrier" })).toBe("carrier");
    expect((await backing.readPositionSegment().positionsByPlacement("carrier")).map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity("-1", "piece")]);
    const committedHead = backing.readSegmentedStockHead();
    expect(await inventory.fungibility.scrap(command)).toEqual({ ...scrapped, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(committedHead);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("captures empty carrier descendants without materializing every full ancestry path", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    await inventory.stock.receive({ operationId: "empty-chain-receive", occurredAtEpochMs: time0,
      to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "empty-chain-embody", occurredAtEpochMs: time0 + 1,
      from: { itemId: "first", placementNodeId: "store" }, serialId: "carrier",
      amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    /** Public moves establish an actual empty subtree, with no fabricated stock or topology rows. */
    const emptyNodes = Array.from({ length: 32 }, (_, index) => "empty-chain-" + index);
    let parent = "carrier";
    for (const nodeId of emptyNodes) {
      await inventory.placement.move({ operationId: "attach-" + nodeId, occurredAtEpochMs: time1, nodeId, into: parent });
      parent = nodeId;
    }
    const world = await backing.readWorld();
    const request = {
      fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" },
    };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    const segment = backing.readPlacementSegment();
    /** Count actual adapter path reads without replacing their returned facts. */
    const ancestry = vi.fn(segment.ancestry.bind(segment));
    /** Parent-edge calls must stay linear even if a planner stops using the ancestry helper. */
    const parents = vi.fn(segment.parentNodeId.bind(segment));
    const children = vi.fn(segment.childNodeIds.bind(segment));
    vi.spyOn(backing, "readPlacementSegment").mockImplementation(() => ({
      ...segment, ancestry, parentNodeId: parents, childNodeIds: children,
    }));
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("An ordinary preview requested the whole world."));
    const head = backing.readSegmentedStockHead();
    expect(await inventory.fungibility.plan(request)).toEqual(expected);
    expect(expected.shortfall).toEqual(parseQuantity("0", "equivalent"));
    expect(new Set(children.mock.calls.map(([nodeId]) => nodeId))).toEqual(new Set(["carrier", ...emptyNodes]));
    expect(children).toHaveBeenCalledTimes(emptyNodes.length + 1);
    expect(ancestry.mock.calls.filter(([nodeId]) => emptyNodes.includes(nodeId))).toEqual([]);
    // At most two direct-parent reads per captured node still excludes rebuilding every descendant path.
    expect(parents.mock.calls.length).toBeLessThanOrEqual((emptyNodes.length + 2) * 2);
    expect(backing.readSegmentedStockHead()).toEqual(head);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("publishes a loaded carrier transfer through real retained bindings without moving signed cargo rows", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0,
      to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "embody-carrier", occurredAtEpochMs: time0 + 1,
      from: { itemId: "first", placementNodeId: "store" }, serialId: "carrier",
      amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    await inventory.placement.move({ operationId: "attach-shelf", occurredAtEpochMs: time1, nodeId: "shelf", into: "carrier" });
    await inventory.stock.receive({ operationId: "receive-nested-cargo", occurredAtEpochMs: time1,
      to: { itemId: "cargo", placementNodeId: "shelf" }, amount: stockAmount("2", "piece") });
    await inventory.stock.issue({ operationId: "record-direct-cargo-deficit", occurredAtEpochMs: time1,
      from: { itemId: "cargo", placementNodeId: "carrier" }, amount: stockAmount("1", "piece") });
    const world = await backing.readWorld();
    const request = {
      /** Immutable rule for selecting one equivalent carrier. */
      fungibilityRevisionId: "pool-v1",
      /** Exact carrier demand in the common pool basis. */
      requested: parseQuantity("1", "equivalent"),
      /** Prefer oldest eligible stock while retaining signed cargo balances. */
      method: InventoryAllocationMethod.Fifo,
      /** The carrier itself must be directly in the source store. */
      scope: { placementNodeIds: ["store"] },
      /** Evaluate the complete cargo component at the movement instant. */
      atEpochMs: time2,
      /** Follow the carrier's nested cargo when checking claim effects. */
      reservationEffect: {
        /** A location transfer preserves the physical contents. */
        kind: InventoryFungibilityReservationEffectKind.Transfer,
        /** Destination used by the hypothetical carrier movement. */
        toPlacementNodeId: "destination",
      },
    };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    /** Capture every current cargo row so an unexpected destination row cannot escape comparison. */
    const cargoPartitionBefore = await backing.readPositionSegment().positionsByItem("cargo");
    expect(cargoPartitionBefore).toHaveLength(2);
    /** Capture and independently validate both signed cargo rows before using them as the conservation oracle. */
    const cargoBefore = await Promise.all(["carrier", "shelf"].map(
      /** Read each permitted cargo placement through the current native position reader. */
      (nodeId) => backing.readPositionSegment().positionsByPlacement(nodeId),
    ));
    expect(cargoBefore.map(
      /** Preserve each placement bucket so omission of the negative row cannot cancel out. */
      (rows) => rows.map(
        /** Compare the full identity and signed exact primary quantity of every cargo row. */
        (row) => [row.key, row.measurements.primary.quantity],
      ),
    )).toEqual([
      [[{
        /** Negative direct cargo is still physical truth for this item. */
        itemId: "cargo",
        /** The debt retains the same immutable definition as the positive cargo. */
        itemRevisionId: "cargo-v1",
        /** Direct carrier deficit must remain distinct from the nested positive row. */
        placementNodeId: "carrier",
      }, parseQuantity("-1", "piece")]],
      [[{
        /** Positive nested cargo belongs to the same stable item. */
        itemId: "cargo",
        /** Preserve the receipt's frozen cargo definition. */
        itemRevisionId: "cargo-v1",
        /** Nested stock remains on the shelf throughout the carrier movement. */
        placementNodeId: "shelf",
      }, parseQuantity("2", "piece")]],
    ]);
    /** Read the current published topology again after each command instead of retaining a prior segment. */
    const readPlacement = backing.readPlacementSegment.bind(backing);
    /** Allow the selected carrier subtree; store/destination children would enumerate unrelated siblings. */
    const children = vi.fn((nodeId: string) => {
      if (nodeId === "store" || nodeId === "destination") throw new Error("Unrelated sibling scan");
    });
    vi.spyOn(backing, "readPlacementSegment").mockImplementation(
      /** Wrap only child enumeration on the reader returned for this acquisition. */
      () => {
        const placement = readPlacement();
        return {
          ...placement,
          /** Retain the sibling-scan trap while forwarding permitted reads to the current reader. */
          childNodeIds: (nodeId: string) => {
            children(nodeId);
            return placement.childNodeIds(nodeId);
          },
        };
      });
    const bindings = vi.spyOn(backing, "readSegmentedEmbodimentNodeId");
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    expect(await inventory.fungibility.plan(request)).toEqual(expected);
    // The selected physical pool already supplied this live carrier.
    expect(bindings).not.toHaveBeenCalled();
    expect(children).toHaveBeenCalledWith("shelf");
    bindings.mockClear();
    children.mockClear();
    const command = { ...request, operationId: "move-loaded-carrier", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
    const transferred = await inventory.fungibility.transfer(command);
    // Mutation must discover its own dependencies; preview observations cannot satisfy these checks.
    expect(bindings).toHaveBeenCalledWith({ itemId: "first", serialId: "carrier" });
    expect(children).toHaveBeenCalledWith("shelf");
    expect(transferred.event.stockEffects.map(({ position, measurementsDelta }) =>
      [position.itemId, position.serialId, position.placementNodeId, measurementsDelta.primary.quantity]))
      .toEqual([["first", "carrier", "destination", parseQuantity("1", "piece")], ["first", "carrier", "store", parseQuantity("-1", "piece")]]);
    expect(await readPlacement().ancestry("shelf")).toEqual(["shelf", "carrier", "destination"]);
    expect(await inventory.read.positions({
      /** Select every current row of the exact carrier item. */
      itemId: "first",
      /** This serial must have moved physically with its placement node. */
      serialIds: ["carrier"],
    })).toEqual([{
      /** A full key excludes any leftover source partition or changed dimension. */
      key: {
        /** Retain the item selected by the fungibility pool. */
        itemId: "first",
        /** Movement cannot rebind the immutable item definition. */
        itemRevisionId: "first-v1",
        /** The unique stock resource follows its node to the destination. */
        placementNodeId: "destination",
        /** Preserve the carrier's exact physical identity. */
        serialId: "carrier",
      },
      /** Exactly one complete physical piece remains live. */
      measurements: {
        /** This scalar carrier has one stock axis. */
        primary: {
          /** Retain the original piece axis. */
          axisId: "pieces",
          /** Conserve the one serialized carrier. */
          quantity: parseQuantity("1", "piece"),
        },
        /** The scalar fixture has no independent measurements. */
        independent: [],
      },
    }]);
    expect(await Promise.all(["carrier", "shelf"].map((nodeId) => backing.readPositionSegment().positionsByPlacement(nodeId))))
      .toEqual(cargoBefore);
    expect(await backing.readPositionSegment().positionsByItem("cargo")).toEqual(cargoPartitionBefore);
    const committedHead = backing.readSegmentedStockHead();
    expect(await inventory.fungibility.transfer(command)).toEqual({ ...transferred, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(committedHead);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("retires selected nested carriers child first and retains both serial bindings without a world read", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    for (const [itemId, nodeId, placementNodeId, occurredAtEpochMs] of [
      ["first", "A-parent", "store", time0], ["second", "Z-child", "A-parent", time1],
    ] as const) {
      await inventory.stock.receive({ operationId: `receive-${nodeId}`, occurredAtEpochMs,
        to: { itemId, placementNodeId }, amount: stockAmount("1", "piece") });
      await inventory.stock.individualize({ operationId: `embody-${nodeId}`, occurredAtEpochMs: occurredAtEpochMs + 1,
        from: { itemId, placementNodeId }, serialId: nodeId, amount: stockAmount("1", "piece"),
        asPlacementNode: { acceptsPlacement: true } });
    }
    const world = await backing.readWorld();
    const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("2", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { withinPlacementNodeIds: ["store"] }, atEpochMs: time2 };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    expect(expected.shortfall).toEqual(parseQuantity("0", "equivalent"));
    /** Read the current published topology again after each command instead of retaining a prior segment. */
    const readPlacement = backing.readPlacementSegment.bind(backing);
    /** Both selected carriers need child checks for joint retirement; their store siblings are outside the component. */
    const children = vi.fn((nodeId: string) => {
      if (nodeId === "store") throw new Error("Unrelated sibling scan");
    });
    vi.spyOn(backing, "readPlacementSegment").mockImplementation(
      /** Wrap only child enumeration on the reader returned for this acquisition. */
      () => {
        const placement = readPlacement();
        return {
          ...placement,
          /** Retain the sibling-scan trap while forwarding permitted reads to the current reader. */
          childNodeIds: (nodeId: string) => {
            children(nodeId);
            return placement.childNodeIds(nodeId);
          },
        };
      });
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    expect(await inventory.fungibility.plan(request)).toEqual(expected);
    const command = { ...request, operationId: "scrap-nested-carriers", occurredAtEpochMs: time2, reason: "Discard both empty carriers." };
    const scrapped = await inventory.fungibility.scrap(command);
    expect(scrapped.event.stockEffects).toHaveLength(2);
    expect(scrapped.event.stockEffects.map(
      /** Both selected serials must publish their complete one-piece stock debit with their original placement. */
      ({ position, measurementsDelta }) => ({
        /** Complete accepted stock key whose publication is being checked. */
        position,
        /** Complete exact physical debit published for the selected serial. */
        measurementsDelta }))).toEqual([
        {
          /** Complete accepted stock key whose publication is being checked. */
          position: {
            /** Stable item identity owning the selected physical stock or claim. */
            itemId: "first",
            /** Exact retained item revision required by this request. */
            itemRevisionId: "first-v1",
            /** Retained serial identity of the selected carrier. */
            serialId: "A-parent",
            /** Original physical location debited by the scrap publication. */
            placementNodeId: "store" },
          /** Complete exact physical debit published for the selected serial. */
          measurementsDelta: {
            /** Exact primary measurement on the retained item definition. */
            primary: {
              /** Frozen primary measurement-axis identity. */
              axisId: "pieces",
              /** Exact one-piece stock debit on this measured axis. */
              quantity: parseQuantity("-1", "piece") },
            /** The scalar fixture has no independent measured contents. */
            independent: [] } },
        {
          /** Complete accepted stock key whose publication is being checked. */
          position: {
            /** Stable item identity owning the selected physical stock or claim. */
            itemId: "second",
            /** Exact retained item revision required by this request. */
            itemRevisionId: "second-v1",
            /** Retained serial identity of the selected carrier. */
            serialId: "Z-child",
            /** Original physical location debited by the scrap publication. */
            placementNodeId: "A-parent" },
          /** Complete exact physical debit published for the selected serial. */
          measurementsDelta: {
            /** Exact primary measurement on the retained item definition. */
            primary: {
              /** Frozen primary measurement-axis identity. */
              axisId: "pieces",
              /** Exact one-piece stock debit on this measured axis. */
              quantity: parseQuantity("-1", "piece") },
            /** The scalar fixture has no independent measured contents. */
            independent: [] } },
      ]);
    for (const [itemId, nodeId] of [["first", "A-parent"], ["second", "Z-child"]] as const) {
      expect(await inventory.read.positions({
        /** Stable item identity owning the selected physical stock or claim. */
        itemId,
        /** The selected retained serial must have no live stock row after scrap. */
        serialIds: [nodeId] })).toEqual([]);
      expect(backing.readSegmentedPlacementNode(nodeId)?.retiredByEventId).toBe(scrapped.event.eventId);
      expect(backing.readSegmentedEmbodimentNodeId({
        /** Stable item identity owning the selected physical stock or claim. */
        itemId,
        /** Retained serial identity of the selected carrier. */
        serialId: nodeId })).toBe(nodeId);
      expect(await readPlacement().parentNodeId(nodeId)).toBeUndefined();
    }
    const committedHead = backing.readSegmentedStockHead();
    expect(await inventory.fungibility.scrap(command)).toEqual({ ...scrapped, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(committedHead);
    expect(children).toHaveBeenCalledWith("A-parent");
    expect(children).toHaveBeenCalledWith("Z-child");
    expect(readWorld).not.toHaveBeenCalled();
  });
});
