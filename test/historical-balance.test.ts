import { describe, expect, it, vi } from "vitest";
import {
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryTrackingRequirement,
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  measuredStockAmount,
  stockAmount,
  unitCode,
  type InventoryOnce,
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
import { createInMemoryInventoryDurableStorage, type InventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, time0 } from "./test-fixtures.js";

/** Fractional pieces with an optional independently measured weight. */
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
async function answer(plan: Promise<unknown>): Promise<unknown> {
  try {
    return await plan;
  } catch (error) {
    return error instanceof Error ? error.message : error;
  }
}

/** Drop only the decimal spelling a row keeps from when it was last empty in recorded or physical order. */
function byValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(byValue);
  if (typeof value !== "object" || value === null) return value;
  const fields: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(value)) {
    if (name === "restatedPositions" || name === "correctionActual" || name === "correctionDesired") continue;
    fields[name] = byValue(field);
  }
  if (typeof fields.amountMinor === "number" && typeof fields.decimals === "number") {
    return { ...fields, amountMinor: fields.amountMinor / 10 ** fields.decimals, decimals: 0 };
  }
  return fields;
}

describe("historical edits compared through their own balances", () => {
  it.each([
    { adapter: "memory", policy: InventoryDeficitPolicy.Record, seeds: 30 },
    { adapter: "memory", policy: InventoryDeficitPolicy.Reject, seeds: 30 },
    { adapter: "documents", policy: InventoryDeficitPolicy.Record, seeds: 12 },
    { adapter: "documents", policy: InventoryDeficitPolicy.Reject, seeds: 12 },
  ])("equal complete replay across mixed histories ($adapter, $policy)", async ({ adapter, policy, seeds }) => {
    const compared = vi.spyOn(balances, "replayInventoryHistoricalBalances");
    let plans = 0;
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
        return weighed ? measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: pieces, unit: "kg" }]) : stockAmount(pieces, "piece");
      };
      const at = () => ordered ? clock.now - 1 : clock.now - 1 - pick(60);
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
      const roots: { readonly eventId: string; readonly occurredAtEpochMs: number }[] = [];
      let assertionIds: string[] = [];
      /** Late assertions can empty a row in physical order but not in recorded order. */
      let repaired = false;
      for (let step = 0; step < 26; step += 1) {
        clock.now += 10;
        const operationId = "step-" + step;
        const occurredAtEpochMs = at();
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
        plans += 1;
        if (kind < 8) {
          const root = roots[pick(roots.length)]!;
          const replacement = movement(pick(3) === 0 ? root.occurredAtEpochMs - pick(40) : root.occurredAtEpochMs);
          const omitted = pick(4) === 0;
          const input: Parameters<InventoryOnce["stock"]["planCorrection"]>[0] = {
            operationId, occurredAtEpochMs: clock.now, correctsEventId: root.eventId, reason,
            replaceWith: (replacements) => omitted ? replacements.omit() : replacement(replacements),
          };
          const planned = await answer(inventory.stock.planCorrection(input));
          const expected = await answer(complete.stock.planCorrection(input));
          if (repaired) expect(byValue(planned), `seed ${seed}, step ${step}`).toEqual(byValue(expected));
          else expect(planned, `seed ${seed}, step ${step}`).toEqual(expected);
          await answer(inventory.stock.correct(input));
        } else {
          const omittedAssertionIds = assertionIds.length !== 0 && pick(3) === 0 ? [assertionIds[pick(assertionIds.length)]!] : [];
          const assertions = Array.from({ length: omittedAssertionIds.length === 0 ? 1 + pick(2) : pick(2) }, (_unused, index) => ({
            assertionId: operationId + "-" + index, assert: movement(at()),
          }));
          const input = { operationId, occurredAtEpochMs: clock.now, reason, assertions, omittedAssertionIds };
          const planned = await answer(inventory.stock.planHistorical(input));
          expect(byValue(planned), `seed ${seed}, step ${step}`).toEqual(byValue(await answer(complete.stock.planHistorical(input))));
          repaired = true;
          const recorded = await answer(inventory.stock.recordHistorical(input));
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
    // Age and out-of-order dependencies may still need connected history.
    expect(selected).toBeGreaterThan(attempts / 4);
  });

  it.each([20, 200])("edits the newest of %i shared receipts without rereading the others", async (receipts) => {
    /** Rows returned while planning, by document family. */
    const read = new Map<string, number>();
    const storage = documentStorage((family, rows) => read.set(family, (read.get(family) ?? 0) + rows));
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time0 + 10_000 }, deficitPolicy: InventoryDeficitPolicy.Reject });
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
