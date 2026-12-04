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
  parseQuantity,
  scalarInventoryMeasurements,
  type InventoryOnceEventResult,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage, inventoryEventResourceKeys, type InventorySegmentedResourceEventPage } from "../src/storage-api.js";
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
    /** One retained receipt funds both items before their independent cohort histories. */
    operationId: "seed",
    /** The later detach operations create the cohorts after this physical supply exists. */
    occurredAtEpochMs: time0,
    /** Fund the two resolved cohorts and the fixture's later histories without sharing item identity. */
    lines: [{
      /** Place item A at the original shared shelf. */
      to: a,
      /** Supply the resolved cohort and later item-A operations. */
      amount: stockAmount("12", "piece"),
    }, {
      /** Place item B independently at the same shelf. */
      to: b,
      /** Supply the resolved item-B cohort and its later histories. */
      amount: stockAmount("8", "piece"),
    }],
  });
  const resolvedA = whereaboutsCohort((await inventory.stock.detach({
    operationId: "resolved-a", occurredAtEpochMs: time1, from: a, amount: stockAmount("2", "piece"),
  })).event);
  const resolvedB = whereaboutsCohort((await inventory.stock.detach({
    operationId: "resolved-b", occurredAtEpochMs: time1, from: b, amount: stockAmount("2", "piece"),
  })).event);
  await inventory.stock.issueMany({
    /** One shared event resolves the two independently detached cohorts. */
    operationId: "resolve-wide",
    /** Resolve both cohorts after their detach assertions. */
    occurredAtEpochMs: time2,
    /** Consume each cohort's complete quantity in the same retained event. */
    lines: [{
      /** Select the kernel-owned item-A cohort position. */
      from: resolvedA.position,
      /** Resolve all two pieces detached for item A. */
      amount: stockAmount("2", "piece"),
    }, {
      /** Select the distinct kernel-owned item-B cohort position. */
      from: resolvedB.position,
      /** Resolve all two pieces detached for item B. */
      amount: stockAmount("2", "piece"),
    }],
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

  /** A transformation can legitimately retain one detached lifecycle across many different items. */
  it("hydrates only requested current items while preserving complete shared-cohort history", async () => {
    const targetItemId = "shared-item-a";
    const otherItemIds = Array.from({ length: 32 }, /** Give every inherited output its own valid item. */ (_, index) => "shared-item-b-" + index);
    const itemIds = [targetItemId, ...otherItemIds];
    const catalog = defineInventoryCatalog({
      itemRevisions: itemIds.map(/** All transformations use ordinary compatible scalar units. */ (itemId) => defineScalarInventoryItem({
        itemId, revisionId: itemId + "-v1", axisId: "pieces", unit: "piece",
      })),
      activeItemRevisionIds: Object.fromEntries(itemIds.map(/** Resolve every output against its real catalog revision. */ (itemId) => [itemId, itemId + "-v1"])),
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
    await inventory.stock.receive({
      operationId: "shared-cohort-receive", occurredAtEpochMs: time0,
      to: { itemId: targetItemId, placementNodeId: "shared-store" }, amount: stockAmount("33", "piece"),
    });
    const detached = whereaboutsCohort((await inventory.stock.detach({
      operationId: "shared-cohort-detach", occurredAtEpochMs: time1,
      from: { itemId: targetItemId, placementNodeId: "shared-store" }, amount: stockAmount("33", "piece"),
    })).event);
    const transformed = await inventory.stock.transform({
      operationId: "shared-cohort-transform", occurredAtEpochMs: time2,
      consume: [{ position: detached.position, itemRevisionId: targetItemId + "-v1", amount: stockAmount("32", "piece") }],
      produce: otherItemIds.map(/** Inherit the actual source lifecycle while changing the valid output item and revision. */ (itemId) => ({
        position: { ...detached.position, itemId, itemRevisionId: itemId + "-v1" },
        itemRevisionId: itemId + "-v1", amount: stockAmount("1", "piece"),
      })),
    });
    expect(transformed.event.stockEffects).toHaveLength(33);
    const input = { itemIds: [targetItemId] };
    const snapshot = await inventory.read.snapshot();
    const reader = storage.readPositionSegment();
    const queryPositions = vi.fn(reader.queryPositions.bind(reader));
    const capability: InventorySegmentedPositionStorageCapability = storage;
    vi.spyOn(capability, "readPositionSegment").mockReturnValue({ ...reader, queryPositions });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Shared-cohort reads requested the complete world."));
    const cold = createInventoryOnce({ storage, clock: clockAt(time3) });
    const current = await cold.read.whereabouts(input);
    const currentHydrations = queryPositions.mock.calls.filter(/** Exclude initial current-item discovery from exact-cohort hydration. */ ([selector]) => selector.whereaboutsIds !== undefined);
    queryPositions.mockClear();
    const history = await cold.read.whereaboutsHistory(input);
    const historyHydrations = queryPositions.mock.calls.filter(/** History must inspect every retained item's actual current rows. */ ([selector]) => selector.whereaboutsIds !== undefined);
    expect(current).toEqual(snapshot.whereabouts(input));
    expect(history).toEqual(snapshot.whereaboutsHistory(input));
    expect(current).toHaveLength(1);
    expect(current[0]?.whereaboutsId).toBe(detached.whereaboutsId);
    expect(current[0]?.itemIds).toEqual([...itemIds].sort());
    expect(current[0]?.currentPositions).toHaveLength(1);
    expect(current[0]?.currentPositions[0]?.key.itemId).toBe(targetItemId);
    expect(current[0]?.currentPositions[0]?.measurements).toEqual(scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")));
    expect(current[0]?.resolved).toBe(false);
    expect(current[0]?.history.map(/** Retain the complete lifecycle even though current physical output is item-filtered. */ ({ event }) => event.operationId))
      .toEqual(["shared-cohort-detach", "shared-cohort-transform"]);
    expect(history[0]?.itemIds).toEqual([...itemIds].sort());
    expect(history[0]?.currentPositions).toHaveLength(itemIds.length);
    expect(history[0]?.resolved).toBe(false);
    expect(world).not.toHaveBeenCalled();
    expect({ current: currentHydrations.length, history: historyHydrations.length })
      .toEqual({ current: 1, history: itemIds.length });
    expect(currentHydrations.map(/** Every current hydration remains restricted to the requested item and actual cohort. */ ([selector]) => selector))
      .toEqual([{ itemId: targetItemId, whereaboutsIds: [detached.whereaboutsId] }]);
    expect(historyHydrations.map(([selector]) => selector)).toEqual(expect.arrayContaining(
      itemIds.map(/** History hydrates exactly this one shared cohort for each retained item, in any call order. */ (itemId) => ({
        itemId, whereaboutsIds: [detached.whereaboutsId],
      })),
    ));
  });


  /** A native adapter can index the public helper's keys without inventing undocumented dependency postings. */
  it.each([false, true])("reads an ordinary detached cohort from public resource postings (canonical=%s)", async (canonical) => {
    /** One scalar revision supplies exact immutable quantity semantics on both read routes. */
    const item = defineScalarInventoryItem({
      /** Stable item retained by the two independently detached cohorts. */
      itemId: "public-cohort",
      /** Explicit revision makes the catalogue identity independent of adapter routing. */
      revisionId: "public-cohort-v1",
      /** One primary axis carries every piece quantity in this witness. */
      axisId: "pieces",
      /** The exact physical unit is compared in the current result. */
      unit: "piece",
    });
    /** Both the native publisher and canonical control use the same accepted catalogue. */
    const catalog = defineInventoryCatalog({
      /** Retain the single declared immutable definition. */
      itemRevisions: [item],
      /** Ordinary receipts select that revision through the current active pointer. */
      activeItemRevisionIds: { "public-cohort": item.revisionId },
    });
    /** The reference publisher supplies genuine committed events and current position indexes. */
    const storage = createInMemoryInventoryDurableStorage();
    /** All fixture stock is authored through ordinary public verbs before the reader is replaced. */
    const writer = createInventoryOnce({
      /** Publish the declared definition through the normal bootstrap path. */
      catalog,
      /** Retain actual native publication and position authority. */
      storage,
      /** Keep record-time cuts fixed while the public operations have distinct occurrence times. */
      clock: clockAt(time3),
    });
    /** Both detaches draw from the same ordinary placed position. */
    const from = {
      /** The source belongs to the declared scalar item. */
      itemId: item.itemId,
      /** A direct placement keeps the later detached cohorts physically distinct. */
      placementNodeId: "public-shelf",
    };
    /** This real receipt supplies enough stock for the selected and unselected cohorts. */
    const received = await writer.stock.receive({
      /** Retain the receipt's durable identity in the resource index. */
      operationId: "public-posting-receive",
      /** The receipt precedes both physical detaches. */
      occurredAtEpochMs: time0,
      /** Publish stock at the ordinary source position. */
      to: from,
      /** Six exact pieces leave an independent placed remainder. */
      amount: stockAmount("6", "piece"),
    });
    /** The selected cohort is created by a supported ordinary detach. */
    const detached = await writer.stock.detach({
      /** This operation must be the exact history's only originating event. */
      operationId: "public-posting-detach",
      /** The selected detach happens after the receipt. */
      occurredAtEpochMs: time1,
      /** Draw from the genuinely funded source position. */
      from,
      /** One piece remains unresolved in the selected cohort. */
      amount: stockAmount("1", "piece"),
    });
    /** A second real cohort is the negative control for exact resource selection. */
    const unrelated = await writer.stock.detach({
      /** Distinguish the unselected lifecycle from the requested one. */
      operationId: "public-posting-unselected",
      /** The later occurrence must not broaden the exact history query. */
      occurredAtEpochMs: time2,
      /** Draw independently from the same placed remainder. */
      from,
      /** Two pieces remain outside the selected cohort. */
      amount: stockAmount("2", "piece"),
    });
    /** Read the kernel-authored cohort identity without fabricating a stock key. */
    const cohort = whereaboutsCohort(detached.event);
    /** Canonical semantics are captured before prohibiting native whole-world fallback. */
    const expected = (await writer.read.snapshot()).whereaboutsHistory({
      /** Only the first real detached cohort belongs to this exact read. */
      whereaboutsIds: [cohort.whereaboutsId],
    });
    /** All public postings describe this one fully published journal cut. */
    const head = storage.readSegmentedStockHead();
    /** The adapter builds its resource index exclusively through the exported shared helper. */
    const postings = new Map<string, InventoryOnceEventResult["event"][]>();
    for (const event of [received.event, detached.event, unrelated.event]) {
      for (const key of inventoryEventResourceKeys(event)) {
        /** Preserve journal order in each independently stored resource posting. */
        const events = postings.get(key);
        if (events === undefined) postings.set(key, [event]);
        else events.push(event);
      }
    }
    expect(postings.get("whereabouts:" + cohort.whereaboutsId)).toEqual([detached.event]);
    /** Replace only the optional resource-query capability with a typed adapter over those public postings. */
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(
      /** Union exact requested postings and page their real committed events in durable order. */
      async (request): Promise<InventorySegmentedResourceEventPage> => {
        /** A retained event appears once even when several requested resources name it. */
        const selected = new Map<number, InventoryOnceEventResult["event"]>();
        for (const key of request.resourceKeys) {
          for (const event of postings.get(key) ?? []) {
            if (event.recordSequence > (request.afterRecordSequence ?? 0)) selected.set(event.recordSequence, event);
          }
        }
        /** This adapter keeps the documented durable ordering and exclusive sequence cursor. */
        const ordered = [...selected.values()].sort(
          /** Sorting committed sequence numbers does not reinterpret event content. */
          (left, right) => left.recordSequence - right.recordSequence,
        );
        /** Reject invalid caller limits just as the reference resource-query adapter does. */
        const limit = request.limit ?? 1_000;
        if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1_000) {
          throw new Error("Resource event query limit must be a positive safe integer at most 1,000.");
        }
        /** Bound the retained posting page without hiding an out-of-contract caller limit. */
        const page = ordered.slice(0, limit);
        /** A nonterminal page resumes strictly after its final returned event. */
        const last = page[page.length - 1];
        return {
          /** Return the exact retained events selected by the public resource index. */
          events: page,
          /** Bind the page to the same published head used by the real position reader. */
          throughRecordSequence: head.recordSequence,
          ...(page.length < ordered.length && last !== undefined
            ? {
                /** Continue only when more matching events remain beyond this page. */
                nextAfterRecordSequence: last.recordSequence,
              }
            : {}),
        };
      },
    );
    /** Reopen the reader without configured catalogue state on the requested supported route. */
    const reader = createInventoryOnce({
      /** The canonical control uses its normal current-contract forwarding adapter. */
      storage: canonical ? canonicalForwardingStorage(storage) : storage,
      /** Both routes observe the same fixed record-time cut. */
      clock: clockAt(time3),
    });
    /** The native route must succeed without falling back to complete-world materialization. */
    const world = vi.spyOn(storage, "readWorld");
    if (!canonical) world.mockRejectedValue(new Error("Public resource history requested the whole world."));
    /** Read the same exact public cohort through the selected route. */
    const actual = await reader.read.whereaboutsHistory({
      /** Keep the second detached lifecycle outside the result. */
      whereaboutsIds: [cohort.whereaboutsId],
    });
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
    expect(actual[0]?.history.map(
      /** The unrelated detach must not leak through a shared item identity. */
      ({ event }) => event.operationId,
    )).toEqual(["public-posting-detach"]);
    expect(actual[0]?.currentPositions[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    expect(resources).toHaveBeenCalledTimes(canonical ? 0 : 1);
    if (!canonical) {
      expect(resources.mock.calls[0]?.[0].resourceKeys).toEqual(["whereabouts:" + cohort.whereaboutsId]);
      expect(world).not.toHaveBeenCalled();
    }
  });

  /** Repeated public corrections must not retain one duplicate item map per shared history event. */
  it.each([false, true])("bounds retained item membership across shared correction histories (canonical=%s)", async (canonical) => {
    /** The public fixture supplies two independent cohorts and their one shared Issue event. */
    const { inventory, storage, resolvedA, resolvedB } = await whereaboutsFixture();
    /** Retain the actual root identity from the completed public Issue operation. */
    const root = (await storage.readOperation("resolve-wide"))?.event;
    if (root === undefined) throw new Error("The shared public Issue event is missing.");
    /** Each omission is an ordinary supported correction of the same retained physical assertion. */
    const corrections = 32;
    for (let index = 0; index < corrections; index += 1) await inventory.stock.correct({
      /** Independent operation identities retain every correction in durable history. */
      operationId: "shared-resolution-correction-" + index,
      /** The correction is recorded after both original cohorts and their Issue. */
      occurredAtEpochMs: time3,
      /** Every correction retains the same real multi-cohort root. */
      correctsEventId: root.eventId,
      /** Preserve the explicit physical assertion that the shared Issue never occurred. */
      reason: "Retain the corrected shared Issue assertion.",
      /** Repeated omission preserves the restored stock while retaining another correction envelope. */
      replaceWith: (plans) => plans.omit(),
    });
    /** Real omission-only envelopes share the restored cohorts while retaining no item sets. */
    const repairOperations: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const prefix = "bounded-empty-membership-" + index;
      await inventory.stock.recordHistorical({
        /** A conserved relot-and-return pair leaves each cohort's final physical stock unchanged. */
        operationId: prefix + "-add", occurredAtEpochMs: time3, reason: "Retain the historical relot-and-return interval.",
        assertions: [resolvedA, resolvedB].flatMap<NonNullable<Parameters<typeof inventory.stock.recordHistorical>[0]["assertions"]>[number]>(
          /** Both ordinary recipes retain the same real cohort and exact one-piece resource. */
          (cohort, ordinal) => [{
            assertionId: prefix + "-" + ordinal + "-out",
            assert: (plans) => plans.reclassifyMany({
              occurredAtEpochMs: time1 + 1,
              consume: [{ from: cohort.position, amount: stockAmount("1", "piece") }],
              produce: [{ to: { ...cohort.position, lotId: prefix }, amount: stockAmount("1", "piece") }],
            }),
          }, {
            assertionId: prefix + "-" + ordinal + "-back",
            assert: (plans) => plans.reclassifyMany({
              occurredAtEpochMs: time1 + 2,
              consume: [{ from: { ...cohort.position, lotId: prefix }, amount: stockAmount("1", "piece") }],
              produce: [{ to: cohort.position, amount: stockAmount("1", "piece") }],
            }),
          }],
        ),
      });
      const omitted = await inventory.stock.recordHistorical({
        /** Omit both assertions to restore the stock while retaining the empty-membership history. */
        operationId: prefix + "-omit", occurredAtEpochMs: time3, reason: "Omit the superseded recovered interval.",
        assertions: [], omittedAssertionIds: [prefix + "-0-out", prefix + "-0-back", prefix + "-1-out", prefix + "-1-back"],
      });
      expect(whereaboutsMembership.inventoryEventWhereaboutsItemMembership(omitted.event).size).toBe(0);
      expect(omitted.event.historicalImpact?.whereaboutsIds.slice().sort()).toEqual([resolvedA.whereaboutsId, resolvedB.whereaboutsId].sort());
      repairOperations.push(prefix + "-add", prefix + "-omit");
    }
    /** The two real cohort identities are the only selected lifecycle results. */
    const selected = [resolvedA.whereaboutsId, resolvedB.whereaboutsId];
    /** Read the same supported history through either public storage route. */
    const reader = canonical ? createInventoryOnce({ storage: canonicalForwardingStorage(storage), clock: clockAt(time3) }) : inventory;
    /** Observe real derivation so nonretained maps must still serve both complete cohort histories. */
    const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    /** Observe native Map storage without replacing any caller value, event or membership result. */
    const nativeSet = Map.prototype.set;
    /** Observe release of the same native cache entries. */
    const nativeDelete = Map.prototype.delete;
    /** Heterogeneous built-in Map arguments require unknown only at this test observation boundary. */
    const entries: {
      /** Actual native map retaining the shared membership entry. */
      readonly cache: Map<unknown, unknown>;
      /** Exact event identity used as this entry's native map key. */
      readonly key: unknown;
      /** Actual item memberships retained by the entry's existing sets. */
      readonly memberships: number;
    }[] = [];
    /** Sum only memberships currently retained by the shared lifecycle cache. */
    let retainedMemberships = 0;
    /** The high-water mark exposes accumulation before the later cohort releases entries. */
    let peakMemberships = 0;
    /** Empty maps still retain entries; observe that allocation independently of item membership. */
    let peakEntries = 0;
    /** Observe the private cache's existing value shape while preserving native Map semantics. */
    const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      const result = nativeSet.call(this, key, value);
      if (typeof value === "object" && value !== null && "itemsByCohort" in value &&
          value.itemsByCohort instanceof Map && "remainingConsumers" in value) {
        /** Count actual Set entries, without substituting maps or touching retained event data. */
        let memberships = 0;
        for (const items of value.itemsByCohort.values()) {
          if (!(items instanceof Set)) throw new Error("Shared membership observer expected native item sets.");
          memberships += items.size;
        }
        /** Replacing a native entry must replace, rather than duplicate, its observed weight. */
        const previous = entries.findIndex((entry) => entry.cache === this && entry.key === key);
        if (previous >= 0) retainedMemberships -= entries.splice(previous, 1)[0]?.memberships ?? 0;
        entries.push({ cache: this, key, memberships });
        retainedMemberships += memberships;
        peakMemberships = Math.max(peakMemberships, retainedMemberships);
        peakEntries = Math.max(peakEntries, entries.length);
      }
      return result;
    });
    /** Release accounting follows successful native deletion of the exact observed entry. */
    const release = vi.spyOn(Map.prototype, "delete").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
      const removed = nativeDelete.call(this, key);
      if (removed) {
        const index = entries.findIndex((entry) => entry.cache === this && entry.key === key);
        if (index >= 0) retainedMemberships -= entries.splice(index, 1)[0]?.memberships ?? 0;
      }
      return removed;
    });
    try {
      /** The public reader must keep all corrected history and current physical truth. */
      const lifecycles = await reader.read.whereaboutsHistory({ whereaboutsIds: selected });
      expect(lifecycles).toHaveLength(2);
      for (const [cohort, itemId, origin] of [
        [resolvedA.whereaboutsId, "item-a", "resolved-a"],
        [resolvedB.whereaboutsId, "item-b", "resolved-b"],
      ] as const) {
        const lifecycle = lifecycles.find((row) => row.whereaboutsId === cohort);
        expect(lifecycle?.itemIds).toEqual([itemId]);
        expect(lifecycle?.history.map(({ event }) => event.operationId)).toEqual([
          origin, "resolve-wide", ...Array.from({ length: corrections }, (_, index) => "shared-resolution-correction-" + index),
          ...repairOperations,
        ]);
        expect(lifecycle?.currentPositions.map(({ measurements }) => measurements.primary.quantity)).toEqual([parseQuantity("2", "piece")]);
      }
      expect(retainedMemberships).toBe(0);
      expect(peakMemberships).toBeGreaterThan(0);
      expect(peakMemberships).toBeLessThanOrEqual(selected.length);
      expect(entries).toHaveLength(0);
      expect(peakEntries).toBeGreaterThan(0);
      expect(peakEntries).toBeLessThanOrEqual(selected.length);
      /** Native scoped capture derives each event once before the shared lifecycle cache is constructed. */
      const captureDerivations = canonical ? 0 : 1;
      expect(derive.mock.calls.filter(
        /** The first shared map fits and remains reusable across the selected cohorts. */
        ([event]) => event.operationId === "resolve-wide",
      )).toHaveLength(captureDerivations + 1);
      for (let index = 0; index < corrections; index += 1) {
        expect(derive.mock.calls.filter(
          /** Maps that exceed remaining capacity serve each cohort without being retained. */
          ([event]) => event.operationId === "shared-resolution-correction-" + index,
        )).toHaveLength(captureDerivations + 2);
      }
    } finally {
      retain.mockRestore();
      release.mockRestore();
      derive.mockRestore();
    }
  });

  /** A shared wide event must derive item membership once while serving two independent cohort histories. */
  it("reuses each wide event's item membership across selected whereabouts lifecycles",
    /** Compare both complete lifecycle results while observing only the shared derivation helper. */
    async () => {
    /** The public fixture supplies real resolved cohorts for two different items. */
    const { storage, resolvedA, resolvedB } = await whereaboutsFixture();
    /** This explicit canonical materialization is the retained input to the pure lifecycle reader. */
    const projection = (await storage.readWorld()).projection;
    /** Count membership derivations without changing the real event-to-item mapping. */
    const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    /** Restrict the read to the two cohorts that share the same resolution event. */
    const lifecycles = inventoryWhereaboutsLifecycles(
      projection, new Set([resolvedA.whereaboutsId, resolvedB.whereaboutsId]),
    );
    expect(lifecycles).toHaveLength(2);
    for (const [cohort, itemId, origin] of [
      [resolvedA, "item-a", "resolved-a"], [resolvedB, "item-b", "resolved-b"],
    ] as const) {
      /** Find this known public cohort independently of the returned lifecycle order. */
      const lifecycle = lifecycles.find(
        /** Match the actual missing assertion's stable cohort identity. */
        (row) => row.whereaboutsId === cohort.whereaboutsId
      );
      expect(lifecycle).toMatchObject({
        /** Each lifecycle keeps only its own item despite the shared wide resolution. */
        itemIds: [itemId],
        /** The public recovery consumed every current unplaced position. */
        currentPositions: [],
        /** Retained history remains available after complete physical recovery. */
        resolved: true
      });
      expect(lifecycle?.history.map(
        /** Keep the distinct origin followed by the one shared resolution publication. */
        ({ event }) => event.operationId
      )).toEqual([origin, "resolve-wide"]);
    }
    expect(derive).toHaveBeenCalledTimes(3);
    expect(derive.mock.calls.filter(
      /** The shared resolution must not repeat membership derivation for the second cohort. */
      ([event]) => event.operationId === "resolve-wide"
    )).toHaveLength(1);
  });

  /** Empty history-only envelopes remain correct without retaining uncharged shared entries. */
  it("keeps omission-only membership local across two real historical cohorts", async () => {
    /** The existing public fixture supplies both funded source items and the current canonical journal. */
    const { storage, inventory } = await whereaboutsFixture();
    /** One real historical envelope introduces independent missing/recovery pairs for both items. */
    const added = await inventory.stock.recordHistorical({
      /** Retain one publication identity for both historical cohort origins. */
      operationId: "shared-history-add",
      /** Record the discovered history at the existing final cut. */
      occurredAtEpochMs: time3,
      /** Explain why these already-resolved physical intervals are being retained. */
      reason: "Retain two independently recovered missing intervals.",
      /** Keep each missing assertion immediately paired with its public recovery recipe. */
      assertions: ["item-a", "item-b"].flatMap<NonNullable<Parameters<typeof inventory.stock.recordHistorical>[0]["assertions"]>[number]>(
        /** Both supported recipes restore their source stock before the later ordinary fixture events. */
        (itemId) => [{
          /** Stable identity lets the later omission name this exact assertion. */
          assertionId: itemId + "-shared-missing",
          /** Ordinary missing semantics generate the cohort rather than a hand-built event row. */
          assert: (plans) => plans.markMissing({
            /** The historical loss follows the genuine source receipt. */
            occurredAtEpochMs: time0 + 1,
            /** Each item draws from its own funded source position. */
            from: {
              /** Select this independent source item. */
              itemId,
              /** Both original receipts were placed at the shelf. */
              placementNodeId: "shelf",
            },
            /** One exact piece enters the historical missing cohort. */
            amount: stockAmount("1", "piece"),
          }),
        }, {
          /** Keep the recovery independently addressable for the same omission. */
          assertionId: itemId + "-shared-place",
          /** Ordinary place semantics resolve the actual preceding assertion output. */
          assert: (plans) => plans.place({
            /** Recovery follows that item's historical missing assertion. */
            occurredAtEpochMs: time0 + 2,
            /** Select the cohort generated by the matching public missing recipe. */
            from: plans.outputOf(itemId + "-shared-missing"),
            /** Restore the genuine original source location. */
            into: "shelf",
            /** Recover the entire one-piece cohort. */
            amount: stockAmount("1", "piece"),
          }),
        }],
      ),
    });
    /** Retain the two real cohort identities generated by the public assertion recipes. */
    const cohorts: string[] = [];
    for (const assertion of added.event.historicalRepair?.assertions ?? []) {
      if (assertion.assertionId.endsWith("-shared-missing")) cohorts.push(whereaboutsCohort(assertion.event).whereaboutsId);
    }
    expect(cohorts).toHaveLength(2);
    /** Omitting both resolved pairs changes their histories without inventing current stock. */
    const omitted = await inventory.stock.recordHistorical({
      /** One envelope omits both real intervals. */
      operationId: "shared-history-omit",
      /** Keep the omission at the same accepted record-time cut. */
      occurredAtEpochMs: time3,
      /** Retain the reason for replacing the historical interpretation. */
      reason: "Omit both superseded intervals.",
      /** The second envelope adds no replacement assertions. */
      assertions: [],
      /** Omit all four exact earlier assertions together. */
      omittedAssertionIds: ["item-a-shared-missing", "item-a-shared-place", "item-b-shared-missing", "item-b-shared-place"],
    });
    expect(whereaboutsMembership.inventoryEventWhereaboutsItemMembership(omitted.event).size).toBe(0);
    expect(omitted.event.historicalImpact?.whereaboutsIds).toEqual(expect.arrayContaining(cohorts));
    /** Materialize the actual immutable journal before measuring only the shared lifecycle reducer. */
    const projection = (await storage.readWorld()).projection;
    /** Count semantic derivations while leaving every actual membership result unchanged. */
    const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    /** Both selected histories consume the same addition and the same empty-membership omission. */
    const lifecycles = inventoryWhereaboutsLifecycles(projection, new Set(cohorts));
    expect(lifecycles).toHaveLength(2);
    for (const lifecycle of lifecycles) {
      expect(lifecycle.currentPositions).toEqual([]);
      expect(lifecycle.history.map(
        /** Both shared envelopes remain in durable order for each resolved cohort. */
        ({ event }) => event.operationId,
      )).toEqual(["shared-history-add", "shared-history-omit"]);
    }
    expect(derive).toHaveBeenCalledTimes(3);
    expect(derive.mock.calls.filter(
      /** Nonempty addition membership still shares the existing positive cache capacity. */
      ([event]) => event.operationId === "shared-history-add",
    )).toHaveLength(1);
    expect(derive.mock.calls.filter(
      /** Each selected cohort derives its empty omission locally without a retained cache entry. */
      ([event]) => event.operationId === "shared-history-omit",
    )).toHaveLength(2);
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
    for (const [event, , requestedCohorts] of derive.mock.calls) {
      if (event.operationId === "resolve-wide") {
        expect(requestedCohorts).toEqual(new Set([resolvedA.whereaboutsId]));
      }
    }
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
      for (const resourceKey of ["whereabouts-item:item-a", "whereabouts-last-placement:shelf", "whereabouts:" + whereaboutsId, "dep:whereabouts:" + whereaboutsId]) {
        const page = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: [resourceKey] });
        expect(page.events.map((event) => event.eventId)).toContain(corrected.event.eventId);
      }
      for (const input of [{ itemIds: ["item-a"] }, { whereaboutsIds: [whereaboutsId] }]) {
        const actual = await cold.read.whereaboutsHistory(input);
        expect(actual).toEqual(snapshot.whereaboutsHistory(input));
        expect(actual.find((cohort) => cohort.whereaboutsId === whereaboutsId)?.history.map(({ event }) => event.eventId))
          .toContain(corrected.event.eventId);
      }
      const lastPlacement = { itemIds: ["item-a"], lastPlacementNodeIds: ["shelf"] };
      const actual = await cold.read.whereabouts(lastPlacement);
      expect(actual).toEqual(snapshot.whereabouts(lastPlacement));
      expect(actual.find((cohort) => cohort.whereaboutsId === whereaboutsId)?.history.map(({ event }) => event.eventId))
        .toContain(corrected.event.eventId);
      expect(world).not.toHaveBeenCalled();
    } finally { world.mockRestore(); }
  });

  /** Current cohort selection must stay bounded to matching physical rows and their exact histories. */
  it("reads current item/state/time cohorts without catalogue, claim, whole-world or all-item history reads",
    /** Retain the native no-world and exact-resource controls alongside canonical result parity. */
    async () => {
    /** A real missing assertion supplies the independently known selected cohort. */
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    /** Combine all supported current-cohort filters in the public read request. */
    const input = {
      /** Keep unrelated items outside current physical selection. */
      itemIds: ["item-a"],
      /** Return missing cohorts while the shared physical reader may also select detached stock. */
      states: [InventoryStockWhereaboutsState.Missing],
      /** Match the last known physical shelf, not the current unplaced sentinel. */
      lastPlacementNodeIds: ["shelf"],
      /** Include only missing assertions at or before this occurrence cut. */
      missingBeforeEpochMs: time2,
    };
    /** Obtain the complete canonical result before installing native-route read traps. */
    const expected = (await inventory.read.snapshot()).whereabouts(input);
    /** Preserve the actual typed position reader behind the observation wrapper. */
    const reader = storage.readPositionSegment();
    /** Observe the physical selector while delegating every call to the real reader. */
    const queryPositions = vi.fn(reader.queryPositions.bind(reader));
    /** Use the published optional capability type for the conforming reader wrapper. */
    const capability: InventorySegmentedPositionStorageCapability = storage;
    vi.spyOn(capability, "readPositionSegment").mockReturnValue({
      /** Keep every existing reader capability and its retained source state. */
      ...reader,
      /** Replace only the query entry point with its behavior-preserving spy. */
      queryPositions
    });
    /** Retain the real resource-query owner for the selected cohort's committed history. */
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    /** Retain call evidence so the exact-cohort check cannot pass without a history read. */
    const cohortHistory = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(
      /** Only the cohort found by the current physical selector may hydrate history. */
      (request) => {
      expect(request.resourceKeys).toEqual(["whereabouts:" + currentA.whereaboutsId]);
      return query(request);
    });
    vi.spyOn(storage, "queryInventoryEvents").mockImplementation(
      /** A current cohort query must not expand into general journal history. */
      () => { throw new Error("Unexpected general event query"); }
    );
    vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(
      /** This read needs no catalogue authority beyond already published stock identities. */
      () => { throw new Error("Whereabouts does not need catalogue reads"); }
    );
    vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
      /** Relationship buckets are also unnecessary for current cohort selection. */
      () => { throw new Error("Whereabouts does not need catalogue relationship queries"); }
    );
    vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(
      /** Whereabouts selection must not acquire reservation-planning pools. */
      () => { throw new Error("Whereabouts does not need claims"); }
    );
    /** Native current reads must not fall back to full-world materialization. */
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
    expect(cohortHistory).toHaveBeenCalledWith(expect.objectContaining({
      /** Require history acquisition through this exact selected cohort posting. */
      resourceKeys: ["whereabouts:" + currentA.whereaboutsId],
    }));
    expect(missing?.history.map(
      /** The retained missing assertion must survive the item/state/time filter. */
      ({ event }) => event.operationId,
    )).toContain("missing-a");
    expect(queryPositions).toHaveBeenCalledWith({
      /** The physical selector must remain scoped to the requested item. */
      itemId: "item-a",
      /** Both unplaced physical states may supply the later public missing-state filter. */
      whereaboutsStates: [InventoryStockWhereaboutsState.Detached, InventoryStockWhereaboutsState.Missing],
    });
    expect(await cold.read.whereabouts({ ...input, missingBeforeEpochMs: time2 - 1 })).toEqual([]);
    expect(world).not.toHaveBeenCalled();
  });

  /** Current cross-item placement discovery needs canonical acquisition until a current-position selector exists. */
  it("declines unsupported current last-placement discovery before scanning retained history",
    /** Preserve actual public cohort origins, exact-resource constraints and complete canonical parity. */
    async () => {
    /** Start with one known selected cohort and independently funded stock for the other controls. */
    const { storage, inventory, cold, currentA } = await whereaboutsFixture();
    /** A second item becomes missing at the same requested shelf. */
    const currentB = whereaboutsCohort((await inventory.stock.markMissing({
      /** Retain a distinct public origin for the second selected cohort. */
      operationId: "current-b",
      /** Put this missing assertion exactly on the requested occurrence cut. */
      occurredAtEpochMs: time2,
      /** Draw only from the second item's genuine shelf receipt. */
      from: {
        /** Make the discovery genuinely cross-item. */
        itemId: "item-b",
        /** Share the first cohort's last known physical placement. */
        placementNodeId: "shelf"
      },
      /** Leave one piece missing after the later partial issue. */
      amount: stockAmount("2", "piece"),
    })).event);
    /** A real missing cohort elsewhere shares a later event without joining the selected result. */
    const outside = whereaboutsCohort((await inventory.stock.markMissing({
      /** Give the excluded cohort an independently addressable public origin. */
      operationId: "outside-scope",
      /** Keep time equal so only placement separates this negative control. */
      occurredAtEpochMs: time2,
      /** Use funded stock at a different last known physical location. */
      from: {
        /** Sharing the first selected item's identity must not broaden discovery. */
        itemId: "item-a",
        /** This placement lies outside the requested shelf. */
        placementNodeId: "other-0"
      },
      /** The later issue fully consumes this excluded cohort. */
      amount: stockAmount("1", "piece"),
    })).event);
    await inventory.stock.issueMany({
      /** Publish one real event shared by selected and excluded cohort histories. */
      operationId: "wide-current-outcome",
      /** Keep both outcomes after their missing origins. */
      occurredAtEpochMs: time3,
      /** One selected cohort remains missing while the excluded cohort resolves. */
      lines: [{
        /** Consume only part of the second selected missing cohort. */
        from: currentB.position,
        /** Preserve its other one-piece current position. */
        amount: stockAmount("1", "piece")
      }, {
        /** Consume the entire separately excluded missing cohort. */
        from: outside.position,
        /** Its history remains unrelated even after resolution. */
        amount: stockAmount("1", "piece")
      }],
    });
    await inventory.stock.receive({
      /** Add real ordinary placed-stock noise at the requested shelf. */
      operationId: "noise-at-shelf",
      /** Keep this irrelevant receipt in the same retained journal window. */
      occurredAtEpochMs: time3,
      /** Placed stock must not be mistaken for a missing cohort. */
      to: {
        /** Sharing a selected item does not make this receipt relevant history. */
        itemId: "item-a",
        /** Sharing the shelf still does not create whereabouts membership. */
        placementNodeId: "shelf"
      },
      /** Fund one exact piece of unrelated ordinary stock. */
      amount: stockAmount("1", "piece"),
    });
    /** Request both genuinely missing shelf cohorts without naming their items in advance. */
    const input = {
      /** Discover missing history by its last physical location. */
      lastPlacementNodeIds: ["shelf"],
      /** Exclude resolved and detached outcomes from current results. */
      states: [InventoryStockWhereaboutsState.Missing],
      /** Keep the same occurrence cut used by both selected origins. */
      missingBeforeEpochMs: time2
    };
    /** Capture complete canonical results before native-route restrictions are installed. */
    const expected = (await inventory.read.snapshot()).whereabouts(input);
    expect(expected.map(
      /** The known public origins independently fix the exact selected cohort set. */
      (cohort) => cohort.whereaboutsId
    ).sort()).toEqual([currentA.whereaboutsId, currentB.whereaboutsId].sort());
    expect(expected.every(
      /** Both selected cohorts include retained outcomes as well as their origins. */
      (cohort) => cohort.history.length > 1
    )).toBe(true);
    /** No retained-history scan can stand in for the absent current last-placement index. */
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys")
      .mockRejectedValue(new Error("Current discovery scanned retained history."));
    /** The complete-world owner already supplies the correct unsupported-selector semantics. */
    const world = vi.spyOn(storage, "readWorld");
    expect(await cold.read.whereabouts(input)).toEqual(expected);
    expect(await cold.read.whereabouts({ ...input, missingBeforeEpochMs: time2 - 1 })).toEqual([]);
    expect(resources).not.toHaveBeenCalled();
    expect(world).toHaveBeenCalled();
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
        expect(key === "whereabouts-item:item-a" || key.startsWith("whereabouts:")).toBe(true);
        expect(key).not.toBe("whereabouts:" + resolvedB.whereaboutsId);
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
    const trigger = selection === "item" ? "whereabouts-item:item-a" : "whereabouts:" + currentA.whereaboutsId;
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

/** A full shared cache must not rebuild every selected cohort's item set for each later uncached history. */
it.each([false, true])("derives only current cohort items for nonretained shared events (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "wide-membership", revisionId: "wide-membership-v1", axisId: "pieces", unit: "piece" });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time3),
    catalog: defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } }) });
  /** The first shared event contributes one item cell per selected cohort, exactly filling the retention budget. */
  const size = 64;
  const source = { itemId: item.itemId, placementNodeId: "wide-source" };
  await inventory.stock.receive({ operationId: "wide-membership-stock", occurredAtEpochMs: time0, to: source, amount: stockAmount(String(size * 2), "piece") });
  const cohorts = [];
  for (let index = 0; index < size; index += 1) cohorts.push(whereaboutsCohort((await inventory.stock.detach({
    operationId: "wide-origin-" + index, occurredAtEpochMs: time1, from: source, amount: stockAmount("2", "piece"),
  })).event));
  /** Each detach holds two pieces; these one-piece issues both touch every cohort before resolving it. */
  for (const operationId of ["wide-first", "wide-second"]) await inventory.stock.issueMany({
    operationId, occurredAtEpochMs: time2,
    lines: cohorts.map(({ position }) => ({ from: position, amount: stockAmount("1", "piece") })),
  });
  const reader = canonical ? createInventoryOnce({ storage: canonicalForwardingStorage(storage), clock: clockAt(time3) }) : inventory;
  const derive = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
  try {
    const result = await reader.read.whereaboutsHistory({ whereaboutsIds: cohorts.map(({ whereaboutsId }) => whereaboutsId) });
    expect(result).toHaveLength(size);
    for (const [index, { whereaboutsId }] of cohorts.entries()) {
      const row = result.find((lifecycle) => lifecycle.whereaboutsId === whereaboutsId);
      expect(row?.itemIds).toEqual([item.itemId]);
      expect(row?.history.map(({ event }) => event.operationId)).toEqual(["wide-origin-" + index, "wide-first", "wide-second"]);
      expect(row?.currentPositions).toEqual([]);
    }
    const captureDerivations = canonical ? 0 : 1;
    const first = derive.mock.calls.filter(([event]) => event.operationId === "wide-first");
    expect(first).toHaveLength(captureDerivations + 1);
    let secondMemberships = 0;
    for (const [index, [event]] of derive.mock.calls.entries()) {
      if (event.operationId !== "wide-second") continue;
      const derived = derive.mock.results[index];
      if (derived?.type !== "return") throw new Error("The membership observer expected a real completed derivation.");
      for (const items of derived.value.values()) secondMemberships += items.size;
    }
    console.info("nonretained shared membership cells", { canonical, size, secondMemberships });
    expect(secondMemberships).toBeGreaterThan(0);
    expect(secondMemberships).toBeLessThanOrEqual(size * (captureDerivations + 1));
  } finally { derive.mockRestore(); }
});

/** Cohort-only journal membership should not build item/cohort discovery sets for a real wide public event. */
it("collects wide journal cohort membership without discarded item sets", async () => {
  const size = 32;
  const items = Array.from({ length: size }, (_, index) => defineScalarInventoryItem({
    itemId: "cohort-only-item-" + index, revisionId: "cohort-only-item-" + index + "-v1", axisId: "pieces", unit: "piece",
  }));
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time3), catalog: defineInventoryCatalog({
    itemRevisions: items, activeItemRevisionIds: Object.fromEntries(items.map((item) => [item.itemId, item.revisionId])),
  }) });
  await inventory.stock.receiveMany({ operationId: "cohort-only-stock", occurredAtEpochMs: time0,
    lines: items.map((item) => ({ to: { itemId: item.itemId, placementNodeId: "cohort-only-store" }, amount: stockAmount("1", "piece") })) });
  const cohorts = [];
  for (const item of items) cohorts.push(whereaboutsCohort((await inventory.stock.detach({
    operationId: "detach-" + item.itemId, occurredAtEpochMs: time1,
    from: { itemId: item.itemId, placementNodeId: "cohort-only-store" }, amount: stockAmount("1", "piece"),
  })).event));
  const issued = await inventory.stock.issueMany({ operationId: "cohort-only-resolve", occurredAtEpochMs: time2,
    lines: cohorts.map(({ position }) => ({ from: position, amount: stockAmount("1", "piece") })) });
  const cohortIds = new Set(cohorts.map(({ whereaboutsId }) => whereaboutsId));
  const itemIds = new Set(items.map((item) => item.itemId));
  let cohortItemSetEntries = 0;
  let itemSetAdds = 0;
  const nativeMapSet = Map.prototype.set;
  /** Observe cohort membership while preserving the map's key and value types. */
  const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key, value: Value) {
    if (typeof key === "string" && cohortIds.has(key) && value instanceof Set) cohortItemSetEntries += 1;
    return nativeMapSet.call(this, key, value);
  });
  const nativeAdd = Set.prototype.add;
  const add = vi.spyOn(Set.prototype, "add").mockImplementation(function <Value>(this: Set<Value>, value: Value) {
    if (typeof value === "string" && itemIds.has(value)) itemSetAdds += 1;
    return nativeAdd.call(this, value);
  });
  try {
    expect(whereaboutsMembership.inventoryEventWhereaboutsMembership(issued.event)).toEqual([...cohortIds].sort());
    const cohortOnly = { cohortItemSetEntries, itemSetAdds };
    cohortItemSetEntries = 0; itemSetAdds = 0;
    /** Discovery still needs the complete per-cohort item sets and supplies a live positive control. */
    const discovered = whereaboutsMembership.inventoryEventWhereaboutsItemMembership(issued.event);
    /** Freeze the real observation before assertions construct their independent expected maps. */
    const discovery = { cohortItemSetEntries, itemSetAdds };
    expect(discovered).toEqual(new Map(cohorts.map(({ whereaboutsId, position }) => [whereaboutsId, new Set([position.itemId])])));
    console.info("wide journal membership", { size, cohortOnly, discovery });
    expect(discovery).toEqual({ cohortItemSetEntries: size, itemSetAdds: size });
    expect(cohortOnly).toEqual({ cohortItemSetEntries: 0, itemSetAdds: 0 });
  } finally { add.mockRestore(); retain.mockRestore(); }
});

/** Retention counts only distinct future selected histories, even when a repair names many omitted cohorts. */
it.each([false, true])("counts future selected repair consumers before retaining membership (shared=%s)", async (shared) => {
  const item = defineScalarInventoryItem({ itemId: "future-consumer", revisionId: "future-consumer-v1", axisId: "pieces", unit: "piece" });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time3), catalog: defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
  }) });
  const size = 64;
  const source = { itemId: item.itemId, placementNodeId: "future-consumer-source" };
  await inventory.stock.receive({
    operationId: "future-consumer-stock", occurredAtEpochMs: time0, to: source, amount: stockAmount(String(size + 4), "piece"),
  });
  const selected = [];
  for (const operationId of ["future-selected-a", "future-selected-b"]) selected.push(whereaboutsCohort((await inventory.stock.detach({
    operationId, occurredAtEpochMs: time1, from: source, amount: stockAmount("2", "piece"),
  })).event));
  selected.sort((left, right) => left.whereaboutsId < right.whereaboutsId ? -1 : left.whereaboutsId > right.whereaboutsId ? 1 : 0);
  const first = selected[0];
  const last = selected[1];
  if (first === undefined || last === undefined) throw new Error("Expected two public selected cohorts.");
  const assertionPrefixes = Array.from({ length: size }, (_, index) => "future-omitted-" + index);
  const added = await inventory.stock.recordHistorical({
    operationId: "future-noise-add", occurredAtEpochMs: time3, reason: "Retain independently recovered historical intervals.",
    assertions: assertionPrefixes.flatMap<NonNullable<Parameters<typeof inventory.stock.recordHistorical>[0]["assertions"]>[number]>(
      /** Real missing and recovery recipes create history-only identities without inventing event fields. */
      (prefix) => [{
        assertionId: prefix + "-missing",
        assert: (plans) => plans.markMissing({ occurredAtEpochMs: time0 + 1, from: source, amount: stockAmount("1", "piece") }),
      }, {
        assertionId: prefix + "-place",
        assert: (plans) => plans.place({ occurredAtEpochMs: time0 + 2, from: plans.outputOf(prefix + "-missing"),
          into: source.placementNodeId, amount: stockAmount("1", "piece") }),
      }],
    ),
  });
  const unselectedIds = new Set<string>();
  for (const assertion of added.event.historicalRepair?.assertions ?? []) {
    if (assertion.assertionId.endsWith("-missing")) unselectedIds.add(whereaboutsCohort(assertion.event).whereaboutsId);
  }
  expect(unselectedIds.size).toBe(size);
  const repair = await inventory.stock.recordHistorical({
    operationId: "future-selected-repair", occurredAtEpochMs: time3, reason: "Replace superseded intervals with observed selected recoveries.",
    omittedAssertionIds: assertionPrefixes.flatMap((prefix) => [prefix + "-missing", prefix + "-place"]),
    assertions: (shared ? selected : [first]).map((cohort, index) => ({
      assertionId: "future-selected-place-" + index,
      assert: (plans) => plans.place({ occurredAtEpochMs: time2, from: cohort.position,
        into: source.placementNodeId, amount: stockAmount("1", "piece") }),
    })),
  });
  expect(repair.event.historicalImpact?.whereaboutsIds).toEqual(expect.arrayContaining([...unselectedIds]));
  const selectedIds = new Set(selected.map(({ whereaboutsId }) => whereaboutsId));
  const membership = whereaboutsMembership.inventoryEventWhereaboutsItemMembership(repair.event, undefined, selectedIds);
  expect([...membership.keys()].sort()).toEqual((shared ? selected : [first]).map(({ whereaboutsId }) => whereaboutsId).sort());
  if (shared) {
    /** The future cohort occurs in both evidence sources and must spend exactly one consumer count. */
    expect(membership.has(last.whereaboutsId)).toBe(true);
    expect(repair.event.historicalImpact?.whereaboutsIds).toContain(last.whereaboutsId);
  }
  const projection = (await storage.readWorld()).projection;
  /** Independent exact-cohort reductions provide complete history, item and current-position controls. */
  const expected = selected.flatMap(({ whereaboutsId }) => inventoryWhereaboutsLifecycles(projection, new Set([whereaboutsId])));
  let unselectedAdds = 0;
  let sharedEntries = 0;
  let sharedConsumers: number | undefined;
  const nativeAdd = Set.prototype.add;
  /** Count actual retained identities while leaving every immutable event and native Set result unchanged. */
  const add = vi.spyOn(Set.prototype, "add").mockImplementation(function <Value>(this: Set<Value>, value: Value) {
    if (typeof value === "string" && unselectedIds.has(value)) unselectedAdds += 1;
    return nativeAdd.call(this, value);
  });
  const nativeSet = Map.prototype.set;
  /** Observe only the target event's real shared-cache entry and its exact future-consumer count. */
  const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key, value: Value) {
    if (key === repair.event.eventId && typeof value === "object" && value !== null &&
        "remainingConsumers" in value && typeof value.remainingConsumers === "number") {
      sharedEntries += 1;
      sharedConsumers = value.remainingConsumers;
    }
    return nativeSet.call(this, key, value);
  });
  let result;
  try { result = inventoryWhereaboutsLifecycles(projection, selectedIds); }
  finally { retain.mockRestore(); add.mockRestore(); }
  expect(result).toEqual(expected);
  expect(result?.find(({ whereaboutsId }) => whereaboutsId === first.whereaboutsId)?.history.map(({ event }) => event.operationId))
    .toEqual(["future-selected-a", "future-selected-repair"]);
  expect(sharedEntries).toBe(shared ? 1 : 0);
  expect(sharedConsumers).toBe(shared ? 1 : undefined);
  console.info("future selected repair retention", { shared, unselectedCohorts: size, unselectedAdds, sharedEntries, sharedConsumers });
  expect(unselectedAdds).toBe(0);
  /** Include one history-only impact so narrowing cannot discard its omission envelope. */
  const impactOnlyId = unselectedIds.values().next().value;
  if (impactOnlyId === undefined) throw new Error("Expected a public omitted cohort.");
  const requested = new Set([...selectedIds, impactOnlyId]);
  const expectedIndexed = inventoryWhereaboutsLifecycles(projection, requested);
  expect(expectedIndexed.find(({ whereaboutsId }) => whereaboutsId === impactOnlyId)?.history
    .some(({ event }) => event.eventId === repair.event.eventId)).toBe(true);
  /** Observe only the indexed capture union, excluding journal and reducer work. */
  let collecting = false;
  let discardedImpactAdds = 0;
  const collect = whereaboutsMembership.inventoryEventWhereaboutsMembershipFromItems;
  const collectSpy = vi.spyOn(whereaboutsMembership, "inventoryEventWhereaboutsMembershipFromItems")
    .mockImplementation((...args) => {
      collecting = true;
      try { return collect(...args); }
      finally { collecting = false; }
    });
  const impactAdd = vi.spyOn(Set.prototype, "add").mockImplementation(function <Value>(this: Set<Value>, value: Value) {
    if (collecting && typeof value === "string" && unselectedIds.has(value) && !requested.has(value)) discardedImpactAdds += 1;
    return nativeAdd.call(this, value);
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact impact history requested the whole world."));
  try {
    const indexed = await inventory.read.whereaboutsHistory({ whereaboutsIds: [...requested] });
    expect(indexed).toEqual(expectedIndexed);
    expect(collectSpy).toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
    console.info("selected indexed impact union", { shared, discardedImpactAdds });
    expect(discardedImpactAdds).toBe(0);
  } finally {
    world.mockRestore(); impactAdd.mockRestore(); collectSpy.mockRestore();
  }
});
