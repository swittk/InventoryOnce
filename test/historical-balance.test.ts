import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryTrackingRequirement,
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  defineScalarInventoryItem,
  measuredStockAmount,
  stockAmount,
  unitCode,
  type InventoryOnce,
  type InventoryOnceReceiveInput,
  type InventoryOnceReplacementPlan,
  type InventoryOnceReplacementPlans,
} from "../src/index.js";
import {
  createAtomicDocumentInventoryOnceDurableStorage,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicDocumentPort,
} from "../src/document-storage-api.js";
import { INVENTORY_ONCE_JOURNAL_EVENT_FAMILY } from "../src/document-storage/indexed-journal.js";
import * as balances from "../src/historical-balance.js";
import * as positionHistory from "../src/position-history.js";
import { replayInventoryHistoricalScenario } from "../src/historical-replay.js";
import { inventoryStockPositionIdentity } from "../src/model.js";
import { inventoryPlacementAncestry } from "../src/placement.js";
import { createInMemoryInventoryDurableStorage, type InventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, time0 } from "./test-fixtures.js";

/** Fractional pieces which may be weighed on some movements and not others. */
const catalog = defineInventoryCatalog({
  itemRevisions: [defineInventoryItem({
    itemId: "cloth", revisionId: "cloth-v1",
    primaryAxis: { axisId: "pieces", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("piece"), requirement: InventoryMeasurementRequirement.Required },
    independentAxes: [{ axisId: "weight", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Optional }],
    reservationAxisId: "pieces",
    tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
    qualifiedDimensions: [],
  })],
  activeItemRevisionIds: { cloth: "cloth-v1" },
});

/** Persist journal and state rows with short, honestly paged indexed reads, optionally observing returned rows. */
function documentStorage(observe: (family: string, rows: number) => void = () => {}): InventoryDurableStorage {
  const rows = new Map<string, InventoryOnceAtomicDocument>();
  const documents: InventoryOnceAtomicDocumentPort = {
    ensureClass: async () => {},
    read: async (family, id) => {
      observe(family, 1);
      return rows.get(family + id);
    },
    readMany: async (family, ids) => {
      observe(family, ids.length);
      return ids.map((id) => rows.get(family + id));
    },
    readJournalPostings: async (query) => {
      const page = [...rows.values()].filter((row) =>
        row.namespaceId === query.namespaceId && query.resourceKeys.includes(String(row.resourceKey)) &&
        Number(row.recordSequence) >= query.from && Number(row.recordSequence) <= query.through)
        .sort((left, right) => query.direction * (Number(left.recordSequence) - Number(right.recordSequence)))
        .slice(0, Math.min(7, query.limit));
      observe("postings", page.length);
      return page;
    },
    readStateRecords: async (query) => [...rows.values()].filter((row) =>
      row.namespaceId === query.namespaceId && row.recordKind === query.recordKind && row.present === true &&
      (query.afterKey === undefined || String(row.recordKey) > query.afterKey) &&
      (query.itemId === undefined || row.itemId === query.itemId) &&
      (query.positionIds === undefined || query.positionIds.includes(String(row.positionId))))
      .sort((left, right) => String(left.recordKey) < String(right.recordKey) ? -1 : 1).slice(0, query.limit),
    create: async (family, id, row) => {
      if (rows.has(family + id)) return "existing";
      rows.set(family + id, { ...row });
      return "created";
    },
    compareAndSet: async (family, id, expected, replacement) => {
      const row = rows.get(family + id);
      if (row === undefined || Object.entries(expected).some(([field, value]) => row[field] !== value)) return false;
      rows.set(family + id, { ...row, ...replacement });
      return true;
    },
  };
  return createAtomicDocumentInventoryOnceDurableStorage({ documents, namespaceId: "balances" });
}

/** Repeatable small choices so a differing history can be replayed from its seed. */
function choices(seed: number) {
  let state = seed;
  /** Return one integer from zero up to the bound. */
  return (bound: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % bound;
  };
}

/** Two identical failures are an equal answer too. */
async function answer<Answer extends object>(plan: Promise<Answer>): Promise<Answer | string> {
  try {
    return await plan;
  } catch (error) {
    return String(error);
  }
}

/** Remove trailing zeros without rounding, at any depth of any plan or row, including inside the audit text of a correction. */
function byValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(byValue);
  if (typeof value !== "object" || value === null) return value;
  const fields: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(value)) {
    fields[name] = typeof field === "string" && (name === "correctionActual" || name === "correctionDesired")
      ? field.replace(/,(-?\d+),(\d+),/g, /** Shorten one "amount,decimals" pair. */ (_pair, amount: string, decimals: string) => {
        const shortened = byValue({ amountMinor: Number(amount), decimals: Number(decimals) });
        return `,${JSON.stringify(shortened)},`;
      })
      : byValue(field);
  }
  if (typeof fields.amountMinor === "number" && typeof fields.decimals === "number") {
    while (fields.decimals > 0 && fields.amountMinor % 10 === 0) {
      fields.amountMinor /= 10;
      fields.decimals -= 1;
    }
  }
  return fields;
}

/** Published balances and FIFO ages beside a fresh replay of the complete history. */
async function publishedAndReplayed(storage: InventoryDurableStorage) {
  const { projection } = await storage.readWorld();
  const { actualProjection } = replayInventoryHistoricalScenario({ catalog, deficitPolicy: InventoryDeficitPolicy.Record, projection });
  return {
    published: { positions: { ...projection.positions }, ages: { ...projection.positiveLayerStartedAtEpochMsByPositionId } },
    replayed: { positions: { ...actualProjection.positions }, ages: { ...actualProjection.positiveLayerStartedAtEpochMsByPositionId } },
  };
}

describe("historical edits compared through their own balances", () => {
  it.each([
    { adapter: "memory", policy: InventoryDeficitPolicy.Record, seeds: 20 },
    { adapter: "memory", policy: InventoryDeficitPolicy.Reject, seeds: 20 },
    { adapter: "documents", policy: InventoryDeficitPolicy.Record, seeds: 9 },
    { adapter: "documents", policy: InventoryDeficitPolicy.Reject, seeds: 9 },
  ])("equal complete replay across mixed histories ($adapter, $policy)", async ({ adapter, policy, seeds }) => {
    const compared = vi.spyOn(balances, "replayInventoryHistoricalBalances");
    let plans = 0;
    let exact = 0;
    for (let seed = 1; seed <= seeds; seed += 1) {
      const pick = choices(seed * 7919);
      const backing = adapter === "memory" ? createInMemoryInventoryDurableStorage() : documentStorage();
      const clock = { now: time0 + 1_000 };
      const options = { catalog, clock: { nowEpochMs: () => clock.now }, deficitPolicy: policy };
      const inventory = createInventoryOnce({ ...options, storage: backing });
      const complete = createInventoryOnce({ ...options, storage: canonicalForwardingStorage(backing) });
      const weighed = seed % 3 === 0;
      const fractional = seed % 2 === 0;
      const ordered = seed % 5 === 0;
      const position = () => ({ itemId: "cloth", placementNodeId: "bin-" + pick(3) });
      const amount = () => {
        const pieces = String(1 + pick(6)) + (fractional && pick(3) === 0 ? ".5" : "");
        return weighed && pick(3) !== 0 ? measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: pieces, unit: "kg" }]) : stockAmount(pieces, "piece");
      };
      const occurrence = () => ordered ? clock.now - 1 : clock.now - 1 - pick(60);
      /** Choose one ordinary movement for either a correction or a late assertion. */
      const movement = (occurredAtEpochMs: number) => {
        const kind = pick(5);
        const from = position();
        const to = position();
        const moved = amount();
        return (replacements: Pick<InventoryOnceReplacementPlans, "receive" | "issue" | "transfer">): InventoryOnceReplacementPlan => {
          if (kind < 2) return replacements.receive({ occurredAtEpochMs, to, amount: moved });
          if (kind === 2) return replacements.issue({ occurredAtEpochMs, from, amount: moved });
          return replacements.transfer({ occurredAtEpochMs, from, toPlacementNodeId: to.placementNodeId === from.placementNodeId ? "bin-3" : to.placementNodeId, amount: moved });
        };
      };
      /** Every ordinary movement recorded so far, as a candidate for a later correction. */
      const roots: {
        /** Retained event which a correction names. */
        readonly eventId: string;
        /** Original physical time, from which a correction picks the same or an earlier one. */
        readonly occurredAtEpochMs: number;
      }[] = [];
      /** Late assertions still in effect, which a later repair may omit. */
      let assertionIds: string[] = [];
      /** Compare one edit with complete replay, commit it, then compare the published rows too. */
      const edit = async <Plan extends object, Committed extends object>(
        at: string, plan: (reader: InventoryOnce) => Promise<Plan>, commit: () => Promise<Committed>
      ): Promise<Committed | string> => {
        plans += 1;
        const before = await publishedAndReplayed(backing);
        expect(byValue(before.published), at).toEqual(byValue(before.replayed));
        // After a late entry, a movement can empty a row in recorded but not physical order and drop its trailing zeros.
        const spelledAlike = isDeepStrictEqual(before.published, before.replayed);
        const spelling = spelledAlike ? (value: unknown) => value : byValue;
        if (spelledAlike) exact += 1;
        const planned = await answer(plan(inventory));
        expect(spelling(planned), at).toEqual(spelling(await answer(plan(complete))));
        const committed = await answer(commit());
        // Both planners share the difference builder, so a valid plan must also publish.
        if (typeof planned === "object" && "valid" in planned && planned.valid === true) expect(committed, at).toMatchObject({ event: {} });
        const { published, replayed } = await publishedAndReplayed(backing);
        expect(spelling(published), at).toEqual(spelling(replayed));
        return committed;
      };
      for (let step = 0; step < 26; step += 1) {
        clock.now += 10;
        const operationId = "step-" + step;
        const occurredAtEpochMs = occurrence();
        const kind = pick(9);
        if (kind < 6 || roots.length < 3) {
          const from = position();
          const to = position();
          const moved = amount();
          try {
            const { event } = kind < 3 || roots.length < 3
              ? await inventory.stock.receive({ operationId, occurredAtEpochMs, to, amount: moved })
              : kind === 3 ? await inventory.stock.issue({ operationId, occurredAtEpochMs, from, amount: moved })
                : await inventory.stock.transfer({ operationId, occurredAtEpochMs, from, amount: moved,
                  toPlacementNodeId: from.placementNodeId === to.placementNodeId ? "bin-3" : to.placementNodeId });
            roots.push({ eventId: event.eventId, occurredAtEpochMs });
          } catch {
            // Rejecting an unavailable movement leaves the same history for the next step.
          }
          continue;
        }
        const reason = "Match the physical record.";
        const at = `seed ${seed}, step ${step}`;
        if (kind < 8) {
          const root = roots[pick(roots.length)]!;
          const replacement = movement(pick(3) === 0 ? root.occurredAtEpochMs - pick(40) : root.occurredAtEpochMs);
          const omitted = pick(4) === 0;
          const input: Parameters<InventoryOnce["stock"]["planCorrection"]>[0] = {
            operationId, occurredAtEpochMs: clock.now, correctsEventId: root.eventId, reason,
            replaceWith: (replacements) => omitted ? replacements.omit() : replacement(replacements),
          };
          await edit(at, (reader) => reader.stock.planCorrection(input), () => inventory.stock.correct(input));
        } else {
          const omittedAssertionIds = assertionIds.length !== 0 && pick(3) === 0 ? [assertionIds[pick(assertionIds.length)]!] : [];
          const assertions = Array.from({ length: omittedAssertionIds.length === 0 ? 1 + pick(2) : pick(2) }, (_unused, index) => ({
            assertionId: operationId + "-" + index, assert: movement(occurrence()),
          }));
          const input = { operationId, occurredAtEpochMs: clock.now, reason, assertions, omittedAssertionIds };
          const recorded = await edit(at, (reader) => reader.stock.planHistorical(input), () => inventory.stock.recordHistorical(input));
          if (typeof recorded === "object") {
            assertionIds = [...assertionIds.filter((id) => !omittedAssertionIds.includes(id)), ...assertions.map(({ assertionId }) => assertionId)];
          }
        }
      }
    }
    const { settledResults } = compared.mock;
    let selected = 0;
    for (const { value } of settledResults) if (value !== undefined) selected += 1;
    const attempts = settledResults.length;
    compared.mockRestore();
    expect(plans).toBeGreaterThan(seeds * 4);
    expect(exact).toBeGreaterThan(plans * 0.95);
    // Age and out-of-order dependencies may still need connected history.
    expect(selected).toBeGreaterThan(attempts / 6);
  }, 30_000);

  it.each([
    ["memory", createInMemoryInventoryDurableStorage],
    ["documents", documentStorage],
    ["canonical", () => canonicalForwardingStorage(createInMemoryInventoryDurableStorage())],
  ])("restates digits beside an unrelated placement change (%s)", async (_adapter, open) => {
    const storage = open();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 100 } });
    for (const nodeId of ["shelf", "room", "box"]) {
      await inventory.placement.define({ operationId: nodeId, occurredAtEpochMs: time0, nodeId, placementNode: { category: "storage", acceptsPlacement: true } });
    }
    const to = { itemId: "cloth", placementNodeId: "shelf" };
    await inventory.stock.receive({ operationId: "receipt", occurredAtEpochMs: time0 + 10, to, amount: stockAmount("1", "piece") });
    const amount = stockAmount("1.00", "piece");
    const { event } = await inventory.stock.recordHistorical({
      operationId: "late", occurredAtEpochMs: time0 + 50, reason: "Found the paper record.",
      assertions: [
        { assertionId: "in", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 15, to, amount }) },
        { assertionId: "out", assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 20, from: to, amount }) },
        { assertionId: "move", assert: (plans) => plans.placement({ occurredAtEpochMs: time0 + 30, nodeId: "box", toParentNodeId: "room" }) },
      ],
    });
    expect(event.stockEffects).toEqual([]);
    const { published, replayed } = await publishedAndReplayed(storage);
    expect(published).toEqual(replayed);
  });

  it("ignores the order in which measured axes became short", async () => {
    const [item] = catalog.itemRevisions;
    const weight = item!.independentAxes[0]!;
    const inventory = createInventoryOnce({
      catalog: defineInventoryCatalog({ itemRevisions: [defineInventoryItem({ ...item!, independentAxes: [weight, { ...weight, axisId: "area", unit: unitCode("sqm") }] })], activeItemRevisionIds: catalog.activeItemRevisionIds }),
      storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => time0 + 100 }, deficitPolicy: InventoryDeficitPolicy.Record,
    });
    const from = { itemId: "cloth", placementNodeId: "shelf" };
    /** Record one missing piece measured on each axis, in the given order. */
    const missing = (operationId: string, axes: readonly (readonly [axisId: string, unit: string])[], omittedAssertionIds: readonly string[] = []) => inventory.stock.recordHistorical({
      operationId, occurredAtEpochMs: time0 + 90, reason: "Found the paper record.", omittedAssertionIds,
      assertions: axes.map(([axisId, unit], index) => ({
        assertionId: operationId + "-" + index,
        assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 10 + index, from, amount: measuredStockAmount("1", "piece", [{ axisId, value: "1", unit }]) }),
      })),
    });
    await missing("first", [["weight", "kg"], ["area", "sqm"]]);
    const later = await inventory.stock.issue({ operationId: "later", occurredAtEpochMs: time0 + 40, from, amount: stockAmount("1", "piece") });
    const { event } = await missing("swapped", [["area", "sqm"], ["weight", "kg"]], ["first-0", "first-1"]);
    expect(event.historicalImpact?.affectedEventIds).toHaveLength(4);
    expect(event.historicalImpact?.affectedEventIds).not.toContain(later.event.eventId);
  });

  it("does not report an unchanged assertion whose operation identity was already used", async () => {
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => time0 + 100 } });
    const to = { itemId: "cloth", placementNodeId: "shelf" };
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "first", occurredAtEpochMs: time0 + 10, to, amount });
    const { event } = await inventory.stock.receive({ operationId: "inventory:historical-assertion:op:repair:late", occurredAtEpochMs: time0 + 20, to, amount });
    await inventory.stock.recordHistorical({
      operationId: "repair", occurredAtEpochMs: time0 + 50, reason: "Found the paper record.",
      assertions: [{ assertionId: "late", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 30, to, amount }) }],
    });
    const planned = await inventory.stock.planCorrection({
      operationId: "omit", occurredAtEpochMs: time0 + 90, correctsEventId: event.eventId, reason: "Entered twice.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(planned).toMatchObject({ valid: true, impact: { affectedEventIds: [event.eventId] } });
  });

  it("keeps the stock age when a repair of another balance reorders these movements", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 200 }, deficitPolicy: InventoryDeficitPolicy.Record });
    const shelf = { itemId: "cloth", placementNodeId: "shelf" };
    const bin = { itemId: "cloth", placementNodeId: "bin" };
    const one = stockAmount("1", "piece");
    const { event } = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time0 + 10, to: shelf, amount: stockAmount("6", "piece") });
    await inventory.stock.receive({ operationId: "bin", occurredAtEpochMs: time0 + 90, to: bin, amount: one });
    await inventory.stock.recordHistorical({
      operationId: "late", occurredAtEpochMs: time0 + 100, reason: "Found the paper record.",
      assertions: [{ assertionId: "late", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 60, to: bin, amount: one }) }],
    });
    await inventory.stock.receive({ operationId: "credit", occurredAtEpochMs: time0 + 77, to: shelf, amount: stockAmount("3", "piece") });
    await inventory.stock.transfer({ operationId: "move", occurredAtEpochMs: time0 + 47, from: shelf, toPlacementNodeId: "bin", amount: stockAmount("5", "piece") });
    await inventory.stock.correct({
      operationId: "correct", occurredAtEpochMs: time0 + 150, correctsEventId: event.eventId, reason: "Count was wrong.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 10, to: shelf, amount: stockAmount("3", "piece") }),
    });
    const { projection } = await storage.readWorld();
    const { actualProjection } = replayInventoryHistoricalScenario({ catalog, deficitPolicy: InventoryDeficitPolicy.Record, projection });
    expect({ ...projection.positiveLayerStartedAtEpochMsByPositionId }).toEqual({ ...actualProjection.positiveLayerStartedAtEpochMsByPositionId });
  });

  it.each([
    { secondBin: "shelf", repairTime: 30, transferTime: 20, destination: "rack" },
    { secondBin: "rack", repairTime: 20, transferTime: 10, destination: "shelf" },
  ])("keeps FIFO age when a second repair pulls a transfer to $destination forward", async ({ secondBin, repairTime, transferTime, destination }) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 200 }, deficitPolicy: InventoryDeficitPolicy.Record });
    const amount = stockAmount("4", "piece");
    const bin = { itemId: "cloth", placementNodeId: "bin" };
    const shelf = { itemId: "cloth", placementNodeId: "shelf" };
    await inventory.stock.receive({ operationId: "bin", occurredAtEpochMs: time0 + 30, to: bin, amount });
    await inventory.stock.receive({ operationId: "second", occurredAtEpochMs: time0 + 10, to: { ...shelf, placementNodeId: secondBin }, amount });
    await inventory.stock.recordHistorical({
      operationId: "late-shelf", occurredAtEpochMs: time0 + 40, reason: "Found delivery.",
      assertions: [{ assertionId: "shelf", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + repairTime, to: shelf, amount }) }],
    });
    await inventory.stock.transfer({ operationId: "move", occurredAtEpochMs: time0 + transferTime, from: bin, toPlacementNodeId: destination, amount });
    await inventory.stock.recordHistorical({
      operationId: "late-bin", occurredAtEpochMs: time0 + 50, reason: "Found delivery.",
      assertions: [{ assertionId: "bin", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 20, to: bin, amount }) }],
    });
    const { projection } = await storage.readWorld();
    const { actualProjection } = replayInventoryHistoricalScenario({ catalog, deficitPolicy: InventoryDeficitPolicy.Record, projection });
    expect(actualProjection.positiveLayerStartedAtEpochMsByPositionId).toEqual(projection.positiveLayerStartedAtEpochMsByPositionId);
  });

  it.each(["native", "document"])("lists a repair under a balance whose only change is its precision (%s)", async (route) => {
    const storage = route === "native" ? createInMemoryInventoryDurableStorage() : documentStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 200 }, deficitPolicy: InventoryDeficitPolicy.Record });
    const shelf = { itemId: "cloth", placementNodeId: "shelf", lotId: "shared" };
    /** Record one shelf movement in the order it was entered. */
    const move = (verb: "receive" | "issue", at: number, pieces: string) => inventory.stock[verb]({
      operationId: verb + at, occurredAtEpochMs: time0 + at, from: shelf, to: shelf, amount: stockAmount(pieces, "piece"),
    });
    await move("receive", 10, "1.00");
    await move("issue", 30, "1");
    await move("receive", 20, "1");
    await move("issue", 50, "3");
    const { event: last } = await move("receive", 60, "4");
    // The late bin receipt puts the shelf movements in physical order, which keeps the scale of the first receipt.
    const { event: repair } = await inventory.stock.recordHistorical({
      operationId: "late", occurredAtEpochMs: time0 + 100, reason: "Found the paper record.",
      assertions: [{ assertionId: "late", assert: (plans) => plans.receive({
        occurredAtEpochMs: time0 + 25, to: { ...shelf, placementNodeId: "bin" }, amount: stockAmount("1", "piece") }) }],
    });
    expect(repair.stockEffects.map(({ position }) => position.placementNodeId)).toEqual(["bin"]);
    expect(repair.historicalImpact?.restatedPositions?.map(({ key }) => key.placementNodeId)).toEqual(["shelf"]);
    if (!positionHistory.inventoryStorageSupportsPositionHistory(storage)) throw new Error("This route has no position history.");
    const { entries } = await storage.queryInventoryPositionHistory({
      positionId: inventoryStockPositionIdentity(last.stockEffects[0]!.position), afterRecordSequence: last.recordSequence,
    });
    expect(entries).toEqual([{ recordSequence: repair.recordSequence, event: repair }]);
    expect((await inventory.read.events({ placementNodeIds: ["shelf"] })).events.at(-1)).toEqual(repair);
    await inventory.stock.correct({
      operationId: "recount", occurredAtEpochMs: time0 + 150, correctsEventId: last.eventId, reason: "Miscounted.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 60, to: shelf, amount: stockAmount("5", "piece") }),
    });
    const { published, replayed } = await publishedAndReplayed(storage);
    expect(published).toEqual(replayed);
  });

  it("keeps the placement order when a late assertion or a correction reorders connected moves", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 200 }, deficitPolicy: InventoryDeficitPolicy.Record });
    const amount = stockAmount("1", "piece");
    for (const nodeId of ["box", "bin", "rack", "rack-north", "rack-south", "shelf", "shelf-north", "shelf-south"]) {
      await inventory.placement.define({ operationId: nodeId, occurredAtEpochMs: time0, nodeId, placementNode: { category: "storage", acceptsPlacement: true } });
    }
    /** Move one node north, then record its earlier move south. */
    const moveTwice = async (nodeId: string) => {
      await inventory.placement.move({ operationId: "move-" + nodeId + "-north", occurredAtEpochMs: time0 + 30, nodeId, into: nodeId + "-north" });
      await inventory.placement.move({ operationId: "move-" + nodeId + "-south", occurredAtEpochMs: time0 + 20, nodeId, into: nodeId + "-south" });
    };
    /** Record one receipt which was missed between those moves. */
    const receiveLate = (placementNodeId: string) => inventory.stock.recordHistorical({
      operationId: "late-" + placementNodeId, occurredAtEpochMs: time0 + 100, reason: "Found the paper record.",
      assertions: [{ assertionId: placementNodeId, assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 25, to: { itemId: "cloth", placementNodeId }, amount }) }],
    });
    /** Published and rebuilt parent of one moved node. */
    const parents = async (nodeId: string) => {
      const { projection } = await storage.readWorld();
      const { actualProjection } = replayInventoryHistoricalScenario({ catalog, deficitPolicy: InventoryDeficitPolicy.Record, projection });
      return [projection, actualProjection].map(({ placement }) => inventoryPlacementAncestry(placement, nodeId)[1]);
    };
    // A receipt already recorded cannot retroactively move a subsequent command ahead of the earlier move.
    await inventory.placement.move({ operationId: "north", occurredAtEpochMs: time0 + 30, nodeId: "box", into: "rack-north" });
    await receiveLate("box");
    await inventory.placement.move({ operationId: "south", occurredAtEpochMs: time0 + 20, nodeId: "box", into: "rack-south" });
    expect(await parents("box")).toEqual(["rack-south", "rack-south"]);
    await moveTwice("rack");
    await receiveLate("rack");
    expect(await parents("rack")).toEqual(["rack-north", "rack-north"]);

    // Here only the later bin receipt makes the late one pull the transfer, and the shelf's moves, ahead.
    const { event } = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time0 + 28, to: { itemId: "cloth", placementNodeId: "bin" }, amount });
    await moveTwice("shelf");
    await inventory.stock.transfer({ operationId: "transfer", occurredAtEpochMs: time0 + 22, from: { itemId: "cloth", placementNodeId: "shelf" }, toPlacementNodeId: "bin", amount });
    await receiveLate("bin");
    expect(await parents("shelf")).toEqual(["shelf-north", "shelf-north"]);
    await inventory.stock.correct({
      operationId: "omit", occurredAtEpochMs: time0 + 150, correctsEventId: event.eventId, reason: "Entered twice.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(await parents("shelf")).toEqual(["shelf-south", "shelf-south"]);
  });

  it("keeps the stock age of other lots when a late entry changes which receipts come first", async () => {
    /** One receipt, by bin, lot and time. An omission takes back the first receipt instead of adding more. */
    type Entry = readonly [placementNodeId: string, lotId: string, occurredAt: number];
    const histories: readonly { readonly steps: readonly (readonly [kind: "ordinary" | "late", entry: Entry])[]; readonly edit: readonly Entry[] | "omit" }[] = [
      // The earlier ordinary receipt follows a late entry recorded before it.
      { steps: [["late", ["bin", "b", 50]], ["ordinary", ["bin", "b", 20]]], edit: [["bin", "a", 40]] },
      // Only the earlier of two entries passes the receipts recorded out of order.
      { steps: [["ordinary", ["bin", "b", 50]], ["ordinary", ["bin", "b", 20]], ["ordinary", ["bin", "c", 90]]], edit: [["bin", "a", 40], ["bin", "a", 80]] },
      // A second late entry was placed ahead of the receipt being omitted.
      { steps: [["late", ["bin", "a", 49]], ["ordinary", ["rack", "b", 30]], ["ordinary", ["rack", "b", 20]], ["late", ["bin", "b", 40]]], edit: "omit" },
      { steps: [["ordinary", ["bin", "a", 49]], ["ordinary", ["rack", "b", 30]], ["ordinary", ["rack", "b", 20]], ["late", ["bin", "b", 40]]], edit: "omit" },
    ];
    for (const [index, { steps, edit }] of histories.entries()) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 200 } });
      /** Receive one piece at the named time. */
      const receipt = ([placementNodeId, lotId, occurredAt]: Entry) => ({
        occurredAtEpochMs: time0 + occurredAt, to: { itemId: "cloth", placementNodeId, lotId }, amount: stockAmount("1", "piece"),
      });
      /** Record these missed receipts together. */
      const late = (operationId: string, entries: readonly Entry[], omittedAssertionIds: readonly string[] = []) => inventory.stock.recordHistorical({
        operationId, occurredAtEpochMs: time0 + 150, reason: "Found the paper record.", omittedAssertionIds,
        assertions: entries.map((entry, line) => ({ assertionId: operationId + "-" + line, assert: (plans) => plans.receive(receipt(entry)) })),
      });
      const ordinaryEventIds: string[] = [];
      for (const [step, [kind, entry]] of steps.entries()) {
        if (kind === "late") await late("step-" + step, [entry]);
        else ordinaryEventIds[step] = (await inventory.stock.receive({ operationId: "step-" + step, ...receipt(entry) })).event.eventId;
      }
      /** Compare every published age with a rebuild. */
      const check = async (at: string) => {
        const { projection } = await storage.readWorld();
        const { actualProjection } = replayInventoryHistoricalScenario({ catalog, deficitPolicy: InventoryDeficitPolicy.Reject, projection });
        expect(projection.positiveLayerStartedAtEpochMsByPositionId, `history ${index} ${at}`).toEqual(actualProjection.positiveLayerStartedAtEpochMsByPositionId);
      };
      await check("before");
      const correctsEventId = ordinaryEventIds[0];
      if (edit !== "omit") await late("edit", edit);
      else if (correctsEventId === undefined) await late("edit", [], ["step-0-0"]);
      else await inventory.stock.correct({
        operationId: "edit", occurredAtEpochMs: time0 + 150, correctsEventId, reason: "Entered twice.", replaceWith: (plans) => plans.omit(),
      });
      await check("after");
    }
  });

  it.each([
    ["memory", createInMemoryInventoryDurableStorage],
    ["documents", documentStorage],
  ])("replays facts that only share a placement or a lot with the edit (%s)", async (_adapter, open) => {
    const items = ["a", "b", "c"].map((itemId) => defineScalarInventoryItem({
      itemId, revisionId: itemId + "-v1", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
    }));
    const mixed = defineInventoryCatalog({ itemRevisions: items, activeItemRevisionIds: { a: "a-v1", b: "b-v1", c: "c-v1" } });
    const one = stockAmount("1", "piece");
    /** Start an empty store which records its steps at their stated times. */
    const start = () => {
      const storage = open();
      const inventory = createInventoryOnce({ catalog: mixed, storage, clock: { nowEpochMs: () => time0 + 200 }, deficitPolicy: InventoryDeficitPolicy.Record });
      let step = 0;
      /** Receive one piece in the order it was entered. */
      const receive = (occurredAt: number, to: InventoryOnceReceiveInput["to"]) => inventory.stock.receive({
        operationId: "step-" + step++, occurredAtEpochMs: time0 + occurredAt, to, amount: one });
      /** Record one missed receipt. */
      const late = (occurredAt: number, to: InventoryOnceReceiveInput["to"]) => {
        const operationId = "step-" + step++;
        return inventory.stock.recordHistorical({ operationId, occurredAtEpochMs: time0 + 150, reason: "Found the paper record.",
          assertions: [{ assertionId: operationId, assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + occurredAt, to, amount: one }) }] });
      };
      /** Compare every published balance and age with a rebuild. */
      const check = async () => {
        const { projection } = await storage.readWorld();
        const { actualProjection } = replayInventoryHistoricalScenario({ catalog: mixed, deficitPolicy: InventoryDeficitPolicy.Record, projection });
        expect({ ...projection.positiveLayerStartedAtEpochMsByPositionId }).toEqual({ ...actualProjection.positiveLayerStartedAtEpochMsByPositionId });
        expect({ ...projection.positions }).toEqual({ ...actualProjection.positions });
      };
      return { inventory, receive, late, check };
    };

    // A late entry of another item moves the earlier receipt ahead.
    const shelf = start();
    await shelf.late(49, { itemId: "a", placementNodeId: "shelf", lotId: "m" });
    await shelf.receive(2, { itemId: "a", placementNodeId: "shelf", lotId: "m" });
    await shelf.late(39, { itemId: "b", placementNodeId: "shelf" });
    await shelf.check();

    // Only the third item's later receipt shows that the late entry moves the transfer ahead of the rack receipt.
    const moved = start();
    await moved.receive(52, { itemId: "c", placementNodeId: "shelf" });
    await moved.receive(47, { itemId: "a", placementNodeId: "rack" });
    await moved.inventory.stock.transfer({ operationId: "move", occurredAtEpochMs: time0 + 31,
      from: { itemId: "a", placementNodeId: "shelf" }, toPlacementNodeId: "rack", amount: one });
    await moved.late(36, { itemId: "b", placementNodeId: "shelf" });
    await moved.check();

    // The correction itself puts its receipt behind later facts on another shelf.
    const corrected = start();
    await corrected.receive(42, { itemId: "a", placementNodeId: "rack" });
    const { event } = await corrected.receive(45, { itemId: "c", placementNodeId: "shelf" });
    await corrected.late(17, { itemId: "b", placementNodeId: "rack" });
    await corrected.inventory.stock.correct({ operationId: "correct", occurredAtEpochMs: time0 + 160, correctsEventId: event.eventId, reason: "Wrong shelf.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: { itemId: "a", placementNodeId: "rack" }, amount: one }) });
    await corrected.check();

    // Physical order would move this unit before it arrived. A late entry of its lot must not publish that.
    const serial = start();
    const unit = { itemId: "a", placementNodeId: "shelf", lotId: "m", serialId: "1" };
    await serial.receive(43, unit);
    await serial.inventory.stock.transfer({ operationId: "move", occurredAtEpochMs: time0, from: unit, toPlacementNodeId: "rack", amount: one });
    await expect(serial.late(18, { ...unit, placementNodeId: "bin", serialId: "2" })).rejects.toThrow("is not currently positive");
    await serial.check();
  });

  it("plans a backdated receipt without reading the other items on its shelf", async () => {
    /** Journal rows returned while planning. */
    let rows = 0;
    const storage = documentStorage((family, count) => {
      if (family === "postings" || family === INVENTORY_ONCE_JOURNAL_EVENT_FAMILY) rows += count;
    });
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 10_000 } });
    const counts: number[] = [];
    for (let index = 0; index < 200; index += 1) {
      await inventory.stock.receive({
        operationId: "receipt-" + index, occurredAtEpochMs: time0 + 10 + index,
        to: { itemId: "cloth", placementNodeId: "shelf", lotId: "lot-" + index }, amount: stockAmount("1", "piece"),
      });
      if (index !== 19 && index !== 199) continue;
      rows = 0;
      const planned = await inventory.stock.planHistorical({
        operationId: "late", occurredAtEpochMs: time0 + 9_000, reason: "Found the paper record.",
        assertions: [{ assertionId: "late", assert: (plans) => plans.receive({
          occurredAtEpochMs: time0 + 1, to: { itemId: "cloth", placementNodeId: "shelf", lotId: "missed" }, amount: stockAmount("1", "piece"),
        }) }],
      });
      expect(planned).toMatchObject({ valid: true });
      counts.push(rows);
    }
    // Finding the edit's place in the journal is a binary search.
    expect(counts[1]! - counts[0]!).toBeLessThanOrEqual(8);
    expect(counts[1]).toBeLessThanOrEqual(20);
  });

  it("expands a receipt of many positions once", async () => {
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => time0 + 100 } });
    const { event } = await inventory.stock.receiveMany({
      operationId: "many", occurredAtEpochMs: time0,
      lines: Array.from({ length: 50 }, (_unused, index) => ({ to: { itemId: "cloth", placementNodeId: "bin-" + index }, amount: stockAmount("1", "piece") })),
    });
    const expanded = vi.spyOn(positionHistory, "inventoryEventPositionMovements");
    await inventory.stock.planCorrection({
      operationId: "omit", occurredAtEpochMs: time0 + 50, correctsEventId: event.eventId, reason: "Entered twice.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(expanded).toHaveBeenCalledTimes(1);
    expanded.mockRestore();
  });

  it.each(["restore", "empty", "precision", "debt"])("recovers an uninterrupted opening without reading every top-up (%s)", async (scenario) => {
    let postings = 0;
    const storage = documentStorage((family, rows) => { if (family === "postings") postings += rows; });
    const inventory = createInventoryOnce({ catalog, storage, deficitPolicy: InventoryDeficitPolicy.Record });
    const to = { itemId: "cloth", placementNodeId: "shelf" };
    const occurredAtEpochMs = time0 + 102;
    for (let i = 0; i < 100; i++) await inventory.stock.receive({
      operationId: "prior-" + i, occurredAtEpochMs: time0 + i, to, amount: stockAmount("1", "piece"),
    });
    if (scenario === "debt") await inventory.stock.issue({
      operationId: "debt", occurredAtEpochMs: time0 + 101, from: to, amount: stockAmount("103", "piece"),
    });
    const issue = scenario === "restore" || scenario === "empty";
    const { event } = issue ? await inventory.stock.issue({
      operationId: "sale", occurredAtEpochMs, from: to, amount: stockAmount(scenario === "empty" ? "99" : "100", "piece"),
    }) : await inventory.stock.receive({
      operationId: "receipt", occurredAtEpochMs, to, amount: stockAmount(scenario === "precision" ? "4.1" : "4", "piece"),
    });
    postings = 0;
    await inventory.stock.correct({
      operationId: "edit", occurredAtEpochMs: time0 + 103, correctsEventId: event.eventId, reason: "Incorrect quantity",
      replaceWith: plans => issue
        ? plans.issue({ occurredAtEpochMs, from: to, amount: stockAmount(scenario === "empty" ? "100" : "99", "piece") })
        : plans.receive({ occurredAtEpochMs, to, amount: stockAmount("3", "piece") }),
    });
    expect(postings).toBeLessThan(15);
    const { published, replayed } = await publishedAndReplayed(storage);
    expect(published).toEqual(replayed);
  });

  it("finds the start of an open shortage without crossing the previous empty shelf", async () => {
    let postings = 0;
    const storage = documentStorage((family, rows) => { if (family === "postings") postings += rows; });
    const inventory = createInventoryOnce({ catalog, storage, deficitPolicy: InventoryDeficitPolicy.Record });
    const to = { itemId: "cloth", placementNodeId: "shelf" };
    for (let index = 0; index < 100; index++) await inventory.stock.receive({
      operationId: "prior-" + index, occurredAtEpochMs: time0 + index, to, amount: stockAmount("1", "piece"),
    });
    await inventory.stock.issue({ operationId: "empty", occurredAtEpochMs: time0 + 100, from: to, amount: stockAmount("100", "piece") });
    const shortage = await inventory.stock.issue({
      operationId: "oversold", occurredAtEpochMs: time0 + 101, from: to, amount: stockAmount("4", "piece"),
    });
    const { event } = await inventory.stock.receive({
      operationId: "receipt", occurredAtEpochMs: time0 + 102, to, amount: stockAmount("4", "piece"),
    });
    postings = 0;
    const result = await inventory.stock.correct({
      operationId: "edit", occurredAtEpochMs: time0 + 103, correctsEventId: event.eventId, reason: "Incorrect quantity",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 102, to, amount: stockAmount("3", "piece") }),
    });
    expect(postings).toBeLessThan(15);
    expect(result.event.historicalImpact?.deficits[0]?.startedByEventId).toBe(shortage.event.eventId);
    const { published, replayed } = await publishedAndReplayed(storage);
    expect(published).toEqual(replayed);
  });

  it.each(["same instant", "later shortage"])("leaves older receipts untouched when editing stock (%s)", async (scenario) => {
    let postings = 0;
    const storage = documentStorage((family, rows) => { if (family === "postings") postings += rows; });
    const inventory = createInventoryOnce({ catalog, storage, deficitPolicy: InventoryDeficitPolicy.Record });
    const to = { itemId: "cloth", placementNodeId: "shelf" };
    const occurredAtEpochMs = time0 + 201;
    for (let index = 0; index < 200; index++) await inventory.stock.receive({
      operationId: "prior-" + index, occurredAtEpochMs: scenario === "same instant" ? occurredAtEpochMs : time0 + index,
      to, amount: stockAmount("1", "piece"),
    });
    const { event } = await inventory.stock.receive({
      operationId: "receipt", occurredAtEpochMs, to, amount: stockAmount("4", "piece"),
    });
    if (scenario === "later shortage") await inventory.stock.issue({
      operationId: "issue", occurredAtEpochMs: occurredAtEpochMs + 1, from: to, amount: stockAmount("204", "piece"),
    });
    postings = 0;
    const result = await inventory.stock.correct({
      operationId: "edit", occurredAtEpochMs: occurredAtEpochMs + 2, correctsEventId: event.eventId, reason: "Incorrect quantity",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs, to, amount: stockAmount("3", "piece") }),
    });
    expect(postings).toBeLessThan(12);
    expect(result.event.historicalImpact?.deficits ?? []).toHaveLength(scenario === "later shortage" ? 1 : 0);
    const { published, replayed } = await publishedAndReplayed(storage);
    expect(published).toEqual(replayed);
  });

  it.each([20, 200])("edits the newest of %i shared receipts without rereading the others", async (receipts) => {
    /** Rows returned while planning, by document family. */
    const read = new Map<string, number>();
    const storage = documentStorage((family, rows) => read.set(family, (read.get(family) ?? 0) + rows));
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 10_000 }, deficitPolicy: InventoryDeficitPolicy.Reject });
    // A prior repair cannot pull a later receipt across its insertion boundary.
    if (receipts === 200) await inventory.stock.recordHistorical({
      operationId: "earlier-repair", occurredAtEpochMs: time0, reason: "Found the original delivery.",
      assertions: [{ assertionId: "earlier", assert: (plans) => plans.receive({
        occurredAtEpochMs: time0 - 1, to: { itemId: "cloth", placementNodeId: "shelf", lotId: "other" },
        amount: stockAmount("1", "piece"),
      }) }],
    });
    const eventIds: string[] = [];
    for (let index = 0; index < receipts; index += 1) {
      const { event } = await inventory.stock.receive({
        operationId: "receipt-" + index, occurredAtEpochMs: time0 + index,
        to: { itemId: "cloth", placementNodeId: "shelf" }, amount: stockAmount("20", "piece"),
      });
      eventIds.push(event.eventId);
    }
    /** Correct one retained receipt and return the journal rows its plan needed. */
    async function plan(index: number): Promise<{
      /** Complete event bodies. */
      readonly bodies: number;
      /** Compact index rows. */
      readonly postings: number;
    }> {
      read.clear();
      const planned = await inventory.stock.planCorrection({
        operationId: "edit", occurredAtEpochMs: time0 + 9_000, correctsEventId: eventIds[index]!, reason: "Count was wrong.",
        replaceWith: (plans) => plans.receive({
          occurredAtEpochMs: time0 + index, to: { itemId: "cloth", placementNodeId: "shelf" }, amount: stockAmount("21", "piece"),
        }),
      });
      expect(planned).toMatchObject({ valid: true, impact: { affectedEventIds: [eventIds[index]] } });
      return { bodies: read.get(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY) ?? 0, postings: read.get("postings") ?? 0 };
    }
    const newest = await plan(receipts - 1);
    expect(newest.bodies).toBeLessThanOrEqual(4);
    expect(newest.postings).toBeLessThanOrEqual(6);
    // An older edit must prove later stock was sufficient, using one compact row for each later movement.
    const oldest = await plan(0);
    expect(oldest.bodies).toBeLessThanOrEqual(12);
    expect(oldest.postings).toBeLessThanOrEqual(receipts + 6);
  });
});
