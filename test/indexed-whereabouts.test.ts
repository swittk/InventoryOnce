import { afterEach, describe, expect, it, vi } from "vitest";
import { inventoryWhereaboutsLifecycles } from "../src/whereabouts.js";
import * as whereaboutsMembership from "../src/whereabouts-membership.js";
import {
  createInventoryOnce,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  InventoryStockWhereaboutsState,
  InventoryWhereaboutsAction,
  stockAmount,
  type InventoryOnceEventResult,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import type { InventorySegmentedPositionStorageCapability } from "../src/segmented-state.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

afterEach(() => vi.restoreAllMocks());

/** Resolve the kernel-owned position and checked cohort identity emitted by a physical detach or missing assertion. */
function whereaboutsCohort(event: Pick<InventoryOnceEventResult["event"], "stockEffects">) {
  /** The public event supplies the physical key whose cohort identity the fixture checks below. */
  const position = event.stockEffects.find((effect) => effect.position.whereaboutsId !== undefined)?.position;
  if (position?.whereaboutsId === undefined) throw new Error("Fixture did not create an unresolved cohort.");
  return {
    /** Preserve the complete emitted position for later physical commands. */
    position,
    /** Carry the checked cohort identity without an optional type. */
    whereaboutsId: position.whereaboutsId,
  };
}

/** Retain live, resolved, corrected and omitted cohorts alongside unrelated same-item stock history. */
async function whereaboutsFixture() {
  const items = ["item-a", "item-b"].map((itemId) => defineScalarInventoryItem({
    itemId, revisionId: itemId + "-v1", axisId: "pieces", unit: "piece",
  }));
  const catalog = defineInventoryCatalog({
    itemRevisions: items,
    activeItemRevisionIds: { "item-a": "item-a-v1", "item-b": "item-b-v1" },
  });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
  const a = { itemId: "item-a", placementNodeId: "shelf" };
  const b = { itemId: "item-b", placementNodeId: "shelf" };
  await inventory.stock.receiveMany({
    operationId: "seed", occurredAtEpochMs: time0,
    lines: [{ to: a, amount: stockAmount("12", "piece") }, { to: b, amount: stockAmount("8", "piece") }],
  });
  const resolvedA = whereaboutsCohort((await inventory.stock.detach({
    operationId: "resolved-a", occurredAtEpochMs: time1, from: a, amount: stockAmount("2", "piece"),
  })).event);
  const resolvedB = whereaboutsCohort((await inventory.stock.detach({
    operationId: "resolved-b", occurredAtEpochMs: time1, from: b, amount: stockAmount("2", "piece"),
  })).event);
  await inventory.stock.issueMany({
    operationId: "resolve-wide", occurredAtEpochMs: time2,
    lines: [{ from: resolvedA.position, amount: stockAmount("2", "piece") }, { from: resolvedB.position, amount: stockAmount("2", "piece") }],
  });
  const currentA = whereaboutsCohort((await inventory.stock.detach({
    operationId: "current-a", occurredAtEpochMs: time1, from: a, amount: stockAmount("3", "piece"),
  })).event);
  await inventory.stock.markMissing({
    operationId: "missing-a", occurredAtEpochMs: time2, from: currentA.position, amount: stockAmount("1", "piece"),
  });
  await inventory.stock.detach({
    operationId: "unmatched-a", occurredAtEpochMs: time1, from: a, amount: stockAmount("1", "piece"),
  });
  const corrected = await inventory.stock.detach({
    operationId: "corrected-a", occurredAtEpochMs: time1, from: a, amount: stockAmount("1", "piece"),
  });
  const correctedA = whereaboutsCohort(corrected.event);
  await inventory.stock.correct({
    operationId: "correct-to-issue", occurredAtEpochMs: time2, correctsEventId: corrected.event.eventId,
    reason: "The unit was issued.",
    replaceWith: (plans) => plans.issue({ occurredAtEpochMs: time1, from: a, amount: stockAmount("1", "piece") }),
  });
  const historical = await inventory.stock.recordHistorical({
    operationId: "history-add", occurredAtEpochMs: time2, reason: "Retain a missing and recovery pair.",
    assertions: [
      { assertionId: "historical-missing", assert: (plans) => plans.markMissing({
        occurredAtEpochMs: time0 + 1, from: a, amount: stockAmount("1", "piece"),
      }) },
      { assertionId: "historical-place", assert: (plans) => plans.place({
        occurredAtEpochMs: time0 + 2, from: plans.outputOf("historical-missing"), into: "shelf", amount: stockAmount("1", "piece"),
      }) },
    ],
  });
  const assertion = historical.event.historicalRepair?.assertions[0];
  if (assertion === undefined) throw new Error("Fixture lost its historical assertion.");
  const omittedA = whereaboutsCohort(assertion.event);
  await inventory.stock.recordHistorical({
    operationId: "history-omit", occurredAtEpochMs: time3, reason: "Omit the superseded pair.",
    omittedAssertionIds: ["historical-missing", "historical-place"], assertions: [],
  });
  await inventory.stock.receiveMany({
    operationId: "noise-same-item", occurredAtEpochMs: time3,
    lines: Array.from({ length: 64 }, (_, index) => ({
      to: { itemId: "item-a", placementNodeId: "other-" + index }, amount: stockAmount("1", "piece"),
    })),
  });
  return {
    /** Real indexed adapter retaining every current and resolved cohort. */
    storage,
    /** Configured writer used to publish fixture changes and canonical snapshots. */
    inventory,
    /** Live item-a cohort split between detached and missing stock. */
    currentA,
    /** Item-a cohort fully issued by the shared multi-item event. */
    resolvedA,
    /** Item-b cohort resolved by that same event, for item-filter isolation. */
    resolvedB,
    /** Original detached cohort whose correction replaced it with an issue. */
    correctedA,
    /** Historical missing cohort retained after its assertion pair was omitted. */
    omittedA,
    /** Reader reopened without configured catalogue state. */
    cold: createInventoryOnce({ storage, clock: clockAt(time3) }),
  };
}

describe("indexed item whereabouts reads", () => {
  it("reuses each wide event's item membership across selected whereabouts lifecycles", async () => {
    const { storage, resolvedA, resolvedB } = await whereaboutsFixture();
    const projection = (await storage.readWorld()).projection;
    const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    const lifecycles = inventoryWhereaboutsLifecycles(
      projection, new Set([resolvedA.whereaboutsId, resolvedB.whereaboutsId]),
    );
    expect(lifecycles).toHaveLength(2);
    for (const [cohort, itemId, origin] of [
      [resolvedA, "item-a", "resolved-a"], [resolvedB, "item-b", "resolved-b"],
    ] as const) {
      const lifecycle = lifecycles.find((row) => row.whereaboutsId === cohort.whereaboutsId);
      expect(lifecycle).toMatchObject({ itemIds: [itemId], currentPositions: [], resolved: true });
      expect(lifecycle?.history.map(({ event }) => event.operationId)).toEqual([origin, "resolve-wide"]);
    }
    expect(derive).toHaveBeenCalledTimes(3);
    expect(derive.mock.calls.filter(([event]) => event.operationId === "resolve-wide")).toHaveLength(1);
  });

  /** A public exact read must not allocate intermediate membership for the other cohort in a wide event. */
  it("collects only the requested cohort when indexed history contains a wide public issue", async () => {
    /** Public issueMany retains one event that names two independently detached cohorts. */
    const { storage, inventory, cold, resolvedA } = await whereaboutsFixture();
    /** Exact history selects one side of the real shared issue. */
    const input = {
      /** Keep the other resolved cohort outside both hydration and lifecycle membership. */
      whereaboutsIds: [resolvedA.whereaboutsId],
    };
    /** Canonical semantics are captured before prohibiting whole-world fallback. */
    const expected = (await inventory.read.snapshot()).whereaboutsHistory(input);
    /** Inspect intermediate membership bounds while allowing the real implementation to execute. */
    const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    /** The indexed query must remain native throughout history construction and hydration. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact history requested the whole world."));
    /** The public query retains the selected cohort's complete history. */
    const actual = await cold.read.whereaboutsHistory(input);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
    expect(actual[0]?.itemIds).toEqual(["item-a"]);
    expect(actual[0]?.history.map(
      /** The shared issue remains visible even though its other cohort is not selected. */
      ({ event }) => event.operationId,
    )).toEqual(["resolved-a", "resolve-wide"]);
    expect(derive.mock.calls.some(
      /** Establish that the actual multi-cohort event exercised the selected membership path. */
      ([event]) => event.operationId === "resolve-wide",
    )).toBe(true);
    for (const result of derive.mock.results) {
      if (result.type !== "return") throw new Error("Exact history membership did not return normally.");
      expect([...result.value.keys()]).toEqual([resolvedA.whereaboutsId]);
    }
    expect(world).not.toHaveBeenCalled();
  });

  /** History-only impact survives reuse of a membership map that has no item/cohort pair. */
  it("retains omission-only whereabouts history without item membership", async () => {
    /** Omitting the public missing/recovery pair changes retained history without a physical delta. */
    const { storage, inventory, cold, omittedA } = await whereaboutsFixture();
    /** Locate the actual committed omission, rather than constructing an adapter-only envelope. */
    const omission = Object.values((await storage.readWorld()).projection.events).find(
      /** This operation was authored by stock.recordHistorical in the shared fixture. */
      (event) => event.operationId === "history-omit",
    );
    if (omission === undefined) throw new Error("Public fixture lost its historical omission.");
    expect(whereaboutsMembership.inventoryEventWhereaboutsItemMembership(omission).size).toBe(0);
    expect(omission.historicalImpact?.whereaboutsIds).toContain(omittedA.whereaboutsId);
    /** The historical cohort remains queryable after both embedded assertions are omitted. */
    const input = {
      /** Select the real missing cohort named only by retained impact on the omission event. */
      whereaboutsIds: [omittedA.whereaboutsId],
    };
    /** Compare complete retained history independently of the indexed builder. */
    const expected = (await inventory.read.snapshot()).whereaboutsHistory(input);
    /** A history-only membership must not cause an ordinary query to materialize the world. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Omission history requested the whole world."));
    /** The exact scoped result includes the event with no item/cohort pair. */
    const actual = await cold.read.whereaboutsHistory(input);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
    expect(actual[0]?.history.map(
      /** Retain both publication envelopes in their durable journal order. */
      ({ event }) => event.operationId,
    )).toEqual(["history-add", "history-omit"]);
    expect(world).not.toHaveBeenCalled();
  });

  it("retains physically unchanged placement corrections in exact, item and last-placement whereabouts history", async () => {
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    const placed = await inventory.stock.place({
      operationId: "neutral-placement", occurredAtEpochMs: time2,
      from: currentA.position, into: "shelf", amount: stockAmount("1", "piece"),
    });
    const corrected = await inventory.stock.correct({
      operationId: "neutral-placement-correction", occurredAtEpochMs: time3,
      correctsEventId: placed.event.eventId, reason: "Confirm the same physical placement.",
      replaceWith: (plans) => plans.place({
        occurredAtEpochMs: time2, from: currentA.position, into: "shelf", amount: stockAmount("1", "piece"),
      }),
    });
    expect(corrected.event.stockEffects).toEqual([]);
    expect(corrected.event.historicalImpact?.whereaboutsIds ?? []).toEqual([]);
    const whereaboutsId = currentA.whereaboutsId;
    const snapshot = await inventory.read.snapshot();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Neutral correction history requested the whole world."));
    try {
      for (const resourceKey of ["whereabouts-item:item-a", "whereabouts-last-placement:shelf", "dep:whereabouts:" + whereaboutsId]) {
        const page = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: [resourceKey] });
        expect(page.events.map((event) => event.eventId)).toContain(corrected.event.eventId);
      }
      for (const input of [{ itemIds: ["item-a"] }, { whereaboutsIds: [whereaboutsId] }]) {
        const actual = await cold.read.whereaboutsHistory(input);
        expect(actual).toEqual(snapshot.whereaboutsHistory(input));
        expect(actual.find((cohort) => cohort.whereaboutsId === whereaboutsId)?.history.map(({ event }) => event.eventId))
          .toContain(corrected.event.eventId);
      }
      const lastPlacement = { lastPlacementNodeIds: ["shelf"] };
      const actual = await cold.read.whereabouts(lastPlacement);
      expect(actual).toEqual(snapshot.whereabouts(lastPlacement));
      expect(actual.find((cohort) => cohort.whereaboutsId === whereaboutsId)?.history.map(({ event }) => event.eventId))
        .toContain(corrected.event.eventId);
      expect(world).not.toHaveBeenCalled();
    } finally { world.mockRestore(); }
  });

  it("reads current item/state/time cohorts without catalogue, claim, whole-world or all-item history reads", async () => {
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    const input = {
      itemIds: ["item-a"], states: [InventoryStockWhereaboutsState.Missing],
      lastPlacementNodeIds: ["shelf"], missingBeforeEpochMs: time2,
    };
    const expected = (await inventory.read.snapshot()).whereabouts(input);
    const reader = storage.readPositionSegment();
    const queryPositions = vi.fn(reader.queryPositions.bind(reader));
    const capability: InventorySegmentedPositionStorageCapability = storage;
    vi.spyOn(capability, "readPositionSegment").mockReturnValue({ ...reader, queryPositions });
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation((request) => {
      expect(request.resourceKeys).toEqual(["dep:whereabouts:" + currentA.whereaboutsId]);
      return query(request);
    });
    vi.spyOn(storage, "queryInventoryEvents").mockImplementation(() => { throw new Error("Unexpected general event query"); });
    vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => { throw new Error("Whereabouts does not need catalogue reads"); });
    vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(() => { throw new Error("Whereabouts does not need claims"); });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unexpected whole-world read"));
    /** The public result must contain the known missing cohort as well as match canonical replay. */
    const actual = await cold.read.whereabouts(input);
    expect(actual).toEqual(expected);
    /** A positive identity check keeps parity from passing when both readers drop the cohort. */
    const missing = actual.find(
      /** Match the cohort emitted by the real detach, not an unrelated missing row. */
      (cohort) => cohort.whereaboutsId === currentA.whereaboutsId,
    );
    expect(missing).toBeDefined();
    expect(missing?.history.map(
      /** The retained missing assertion must survive the item/state/time filter. */
      ({ event }) => event.operationId,
    )).toContain("missing-a");
    expect(queryPositions).toHaveBeenCalledWith({
      itemId: "item-a", whereaboutsStates: [InventoryStockWhereaboutsState.Detached, InventoryStockWhereaboutsState.Missing],
    });
    expect(world).not.toHaveBeenCalled();
  });

  it("reads cross-item last-placement cohorts without placed-stock history or unrelated cohort expansion", async () => {
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    const currentB = whereaboutsCohort((await inventory.stock.markMissing({
      operationId: "current-b", occurredAtEpochMs: time2,
      from: { itemId: "item-b", placementNodeId: "shelf" }, amount: stockAmount("2", "piece"),
    })).event);
    const outside = whereaboutsCohort((await inventory.stock.markMissing({
      operationId: "outside-scope", occurredAtEpochMs: time2,
      from: { itemId: "item-a", placementNodeId: "other-0" }, amount: stockAmount("1", "piece"),
    })).event);
    await inventory.stock.issueMany({
      operationId: "wide-current-outcome", occurredAtEpochMs: time3,
      lines: [{ from: currentB.position, amount: stockAmount("1", "piece") }, { from: outside.position, amount: stockAmount("1", "piece") }],
    });
    await inventory.stock.receive({
      operationId: "noise-at-shelf", occurredAtEpochMs: time3,
      to: { itemId: "item-a", placementNodeId: "shelf" }, amount: stockAmount("1", "piece"),
    });
    const input = { lastPlacementNodeIds: ["shelf"], states: [InventoryStockWhereaboutsState.Missing], missingBeforeEpochMs: time2 };
    const expected = (await inventory.read.snapshot()).whereabouts(input);
    expect(expected.map((cohort) => cohort.whereaboutsId).sort()).toEqual([currentA.whereaboutsId, currentB.whereaboutsId].sort());
    expect(expected.every((cohort) => cohort.history.length > 1)).toBe(true);
    const reader = storage.readPositionSegment();
    const queryPositions = vi.fn(reader.queryPositions.bind(reader));
    const capability: InventorySegmentedPositionStorageCapability = storage;
    vi.spyOn(capability, "readPositionSegment").mockReturnValue({ ...reader, queryPositions });
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (request) => {
      for (const key of request.resourceKeys) {
        expect(key === "whereabouts-last-placement:shelf" || key === "dep:whereabouts:" + currentA.whereaboutsId ||
          key === "dep:whereabouts:" + currentB.whereaboutsId).toBe(true);
      }
      const page = await query(request);
      for (const event of page.events) expect(["seed", "noise-at-shelf", "noise-same-item"]).not.toContain(event.operationId);
      return page;
    });
    vi.spyOn(storage, "queryInventoryEvents").mockImplementation(() => { throw new Error("Unexpected general event query"); });
    vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => { throw new Error("Whereabouts does not need catalogue reads"); });
    vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(() => { throw new Error("Whereabouts does not need claims"); });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unexpected whole-world read"));
    expect(await cold.read.whereabouts(input)).toEqual(expected);
    expect(resources.mock.calls.some(([request]) => request.resourceKeys.includes("whereabouts-last-placement:shelf"))).toBe(true);
    expect(queryPositions).toHaveBeenCalled();
    for (const [selector] of queryPositions.mock.calls) {
      expect(selector.whereaboutsIds).toBeDefined();
      expect(selector.whereaboutsIds).not.toContain(outside.whereaboutsId);
    }
    expect(world).not.toHaveBeenCalled();
  });

  it("discovers only selected item cohorts through corrections and omitted history without scanning item stock history", async () => {
    const { storage, inventory, cold, resolvedA, resolvedB, correctedA, omittedA } = await whereaboutsFixture();
    const snapshot = await inventory.read.snapshot();
    const input = { itemIds: ["item-a"], resolved: true };
    const expected = snapshot.whereaboutsHistory(input);
    expect(expected.map((cohort) => cohort.whereaboutsId)).toEqual(expect.arrayContaining([
      resolvedA.whereaboutsId, correctedA.whereaboutsId, omittedA.whereaboutsId,
    ]));
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (request) => {
      for (const key of request.resourceKeys) {
        expect(key === "whereabouts-item:item-a" || key.startsWith("dep:whereabouts:")).toBe(true);
        expect(key).not.toBe("dep:whereabouts:" + resolvedB.whereaboutsId);
      }
      const page = await query(request);
      for (const event of page.events) expect(event.operationId).not.toBe("noise-same-item");
      return page;
    });
    vi.spyOn(storage, "queryInventoryEvents").mockImplementation(() => { throw new Error("Unexpected general event query"); });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unexpected whole-world read"));
    expect(await cold.read.whereaboutsHistory(input)).toEqual(expected);
    for (const [action, cohort] of [
      [InventoryWhereaboutsAction.Corrected, correctedA],
      [InventoryWhereaboutsAction.HistoricallyRepaired, omittedA],
    ] as const) {
      const filtered = { itemIds: ["item-a"], actions: [action] };
      const actual = await cold.read.whereaboutsHistory(filtered);
      expect(actual).toEqual(snapshot.whereaboutsHistory(filtered));
      /** Each fixture action has one known cohort, independently of either history implementation. */
      expect(actual.map((entry) => entry.whereaboutsId)).toEqual([cohort.whereaboutsId]);
    }
    expect(resources.mock.calls.some(([request]) => request.resourceKeys.includes("whereabouts-item:item-a"))).toBe(true);
    expect(world).not.toHaveBeenCalled();
  });

  it("uses canonical current and history reads when the adapter lacks the optional position reader", async () => {
    const { storage, inventory, currentA, resolvedA } = await whereaboutsFixture();
    const snapshot = await inventory.read.snapshot();
    const historyInput = {
      /** Include retained resolved cohorts only for the selected item. */
      itemIds: ["item-a"],
      /** Keep resolved-history filtering with the canonical lifecycle owner. */
      resolved: true,
    };
    const currentInput = {
      /** Select the same item's currently missing cohort. */
      itemIds: ["item-a"],
      /** Preserve the public current-state filter during canonical fallback. */
      states: [InventoryStockWhereaboutsState.Missing],
    };
    const history = snapshot.whereaboutsHistory(historyInput);
    const current = snapshot.whereabouts(currentInput);
    expect(history.map((cohort) => cohort.whereaboutsId)).toContain(resolvedA.whereaboutsId);
    expect(current.map((cohort) => cohort.whereaboutsId)).toEqual([currentA.whereaboutsId]);
    /** This adapter exposes native catalogue, pool and journal capabilities but no position reader. */
    const partial = {
      ...canonicalForwardingStorage(storage),
      /** Native publication fence remains independently available. */
      readSegmentedStockHead: storage.readSegmentedStockHead.bind(storage),
      /** Native stock-pool planning does not imply the optional direct-position reader. */
      readSegmentedStockPool: storage.readSegmentedStockPool.bind(storage),
      /** Keep exact native catalogue lookups available. */
      readInventoryCatalogRecords: storage.readInventoryCatalogRecords.bind(storage),
      /** Keep native catalogue relationship lookups available. */
      queryInventoryCatalogRecords: storage.queryInventoryCatalogRecords.bind(storage),
      /** Retain the complete indexed journal-query capability. */
      queryInventoryEvents: storage.queryInventoryEvents.bind(storage),
      /** Retain indexed cohort/resource discovery independently of current positions. */
      queryInventoryEventsByResourceKeys: storage.queryInventoryEventsByResourceKeys.bind(storage),
    };
    const world = vi.spyOn(storage, "readWorld");
    const reader = createInventoryOnce({ storage: partial, clock: clockAt(time3) });
    expect(await reader.read.whereaboutsHistory(historyInput)).toEqual(history);
    expect(world).toHaveBeenCalledTimes(1);
    world.mockClear();
    expect(await reader.read.whereabouts(currentInput)).toEqual(current);
    expect(world).toHaveBeenCalledTimes(1);
  });

  it("restarts item cohort discovery when publication crosses the current-position read", async () => {
    const { storage, inventory, cold } = await whereaboutsFixture();
    const reader = storage.readPositionSegment();
    const capability: InventorySegmentedPositionStorageCapability = storage;
    /** Publish a new detached cohort after the first item-cohort discovery query. */
    let injected = false;
    /** New cohort identity must be discovered again after the first captured read loses its fence. */
    let addedWhereaboutsId: string | undefined;
    /** Count cohort discovery queries across discarded and accepted capture attempts. */
    let discoveries = 0;
    vi.spyOn(capability, "readPositionSegment").mockReturnValue({
      ...reader,
      /** Return the selected rows from before a real new-cohort publication. */
      queryPositions: async (selector) => {
        const rows = await reader.queryPositions(selector);
        if (selector.itemId === "item-a" && selector.whereaboutsIds === undefined) {
          discoveries += 1;
          if (!injected) {
            injected = true;
            const detached = await inventory.stock.detach({
              operationId: "concurrent-detach", occurredAtEpochMs: time3,
              from: { itemId: "item-a", placementNodeId: "shelf" }, amount: stockAmount("1", "piece"),
            });
            addedWhereaboutsId = whereaboutsCohort(detached.event).whereaboutsId;
          }
        }
        return rows;
      },
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unexpected whole-world read"));
    const input = { itemIds: ["item-a"] };
    const actual = await cold.read.whereabouts(input);
    expect(discoveries).toBe(2);
    if (addedWhereaboutsId === undefined) throw new Error("The interleave did not create its new cohort.");
    expect(actual.map((cohort) => cohort.whereaboutsId)).toContain(addedWhereaboutsId);
    expect(actual.find((cohort) => cohort.whereaboutsId === addedWhereaboutsId)?.history
      .some(({ event }) => event.operationId === "concurrent-detach")).toBe(true);
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    expect(actual).toEqual((await inventory.read.snapshot()).whereabouts(input));
  });

  it.each(["item", "exact"] as const)("rejects exhausted %s cohort capture without a late world fallback", async (selection) => {
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    const trigger = selection === "item" ? "whereabouts-item:item-a" : "dep:whereabouts:" + currentA.whereaboutsId;
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    /** Advance the head after each selected cohort journal read to exhaust capture attempts. */
    let publications = 0;
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (request) => {
      const page = await query(request);
      if (request.resourceKeys.includes(trigger)) {
        publications += 1;
        await inventory.stock.receive({
          operationId: "contention-" + publications, occurredAtEpochMs: time3,
          to: { itemId: "item-b", placementNodeId: "contention" }, amount: stockAmount("1", "piece"),
        });
      }
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unexpected whole-world read"));
    const input = selection === "item" ? { itemIds: ["item-a"] } : { whereaboutsIds: [currentA.whereaboutsId] };
    await expect(cold.read.whereaboutsHistory(input)).rejects.toThrow("could not capture one published revision after 3 attempts");
    expect(publications).toBe(3);
    expect(world).not.toHaveBeenCalled();
  });
});
