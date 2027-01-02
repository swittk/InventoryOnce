import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod,
  defineInventoryCatalog,
  defineInventoryItem,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryTrackingRequirement,
  measuredStockAmount,
  unitCode,
  extendInventoryCatalog,
  defineScalarInventoryItem,
  InventoryDeficitPolicy,
  InventoryEventKind,
  InventoryTraceabilityNodeKind,
  InventoryTraceabilityRelationAction,
  InventoryWhereaboutsAction,
  InventoryStockWhereaboutsState,
  inventoryCatalogSnapshot,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
  type InventoryOnceHistoricalRepairInput,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage, createInMemoryInventorySegmentedPositionStore, InventoryDurableOperationState, InventoryStorageWriteStage, InventoryWorldRevisionConflictError } from "../src/storage-api.js";
import { applyInventoryCommittedEvent, projectInventoryEvents } from "../src/projection.js";
import {
  createInventoryIssueEvent,
  createInventoryPlacementEvent,
  createInventoryReceiptEvent,
} from "../src/commands.js";
import { createInventoryHistoricalRepairEvent } from "../src/historical-repair.js";
import * as historicalRepairBuilder from "../src/historical-repair.js";
import { commitInventoryEvent } from "../src/events.js";
import { createInventoryCorrectionEvent } from "../src/corrections.js";
import { expandInventoryCountHistory, replayInventoryHistoricalScenario } from "../src/historical-replay.js";
import * as eventQuery from "../src/event-query.js";
import { inventoryTraceabilityRelationIdentity } from "../src/traceability.js";
import {
  canonicalForwardingStorage,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Machine-audited bounded historical-repair trace identity. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-HISTORICAL-REPAIR-ATOMIC",
] as const;

/** Read a required replay sequence and name the missing fixture identity on failure. */
function requiredReplaySequence(sequences: ReadonlyMap<string, number>, identity: string): number {
  const sequence = sequences.get(identity);
  if (sequence === undefined) throw new Error(`Missing replay sequence for '${identity}'.`);
  return sequence;
}

describe("late historical repair", () => {

  it.each([
    ["historical", true], ["historical", false], ["correction", true], ["correction", false],
  ] as const)("preserves the historical planning error when replay lookup fails (%s, canonical=%s)", async (kind, canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const original = await inventory.stock.receive({
      operationId: "diagnostic-receipt", occurredAtEpochMs: time0,
      to: loosePosition("diagnostic-store"), amount: stockAmount("5", "piece"),
    });
    const before = await storage.readWorld();
    const planningError = new Error("Published planning world unavailable.");
    const probeError = new Error("Concurrent operation lookup unavailable.");
    /** The first lookup is absent; only the recovery lookup fails. */
    const operation = vi.spyOn(storage, "readOperation").mockResolvedValueOnce(undefined).mockRejectedValue(probeError);
    /** Fail whichever source supplies the definitions, before authoring or replay. */
    const definitions = canonical ? vi.spyOn(storage, "readWorld").mockRejectedValue(planningError)
      : vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw planningError; });
    /** A failed definition capture cannot invoke either application callback. */
    let callbacks = 0;
    try {
      const result = kind === "historical"
        ? inventory.stock.recordHistorical({
          operationId: "diagnostic-repair", occurredAtEpochMs: time2, reason: "Record the earlier delivery.",
          assertions: [{
            assertionId: "diagnostic-delivery",
            assert: (plans) => {
              callbacks += 1;
              return plans.receive({ occurredAtEpochMs: time1, to: loosePosition("diagnostic-store"), amount: stockAmount("1", "piece") });
            },
          }],
        })
        : inventory.stock.correct({
          operationId: "diagnostic-correction", occurredAtEpochMs: time2,
          correctsEventId: original.event.eventId, reason: "Correct the delivered quantity.",
          replaceWith: (plans) => {
            callbacks += 1;
            return plans.receive({ occurredAtEpochMs: time0, to: loosePosition("diagnostic-store"), amount: stockAmount("4", "piece") });
          },
        });
      await expect(result).rejects.toBe(planningError);
      expect(operation).toHaveBeenCalledTimes(2);
      expect(definitions).toHaveBeenCalledTimes(1);
      expect(callbacks).toBe(0);
    } finally {
      operation.mockRestore(); definitions.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(before);
  });




  it.each([false, true])("resumes plan-only historical and correction retries (canonical=%s)", async (canonical) => {
    /** Interrupt each real operation once after its plan has been stored. */
    const interrupted = new Set<string>();
    const backing = createInMemoryInventoryDurableStorage({
      /** Freeze genuine producer plans before any publication. */
      failpoint: ({ operationId, stage, timing }) => {
        if ((operationId === "plan-only-repair" || operationId === "plan-only-correction") &&
            stage === InventoryStorageWriteStage.Begin && timing === "after" && !interrupted.has(operationId)) {
          interrupted.add(operationId);
          throw new Error("Interrupted retained historical plan.");
        }
      },
    });
    /** Exercise canonical-only and native-capable adapters through their actual chosen plan. */
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    /** Retain producer state while exposing the Applying event only through its plan. */
    const readOperation = storage.readOperation.bind(storage);
    vi.spyOn(storage, "readOperation").mockImplementation(async (operationId) => {
      const operation = await readOperation(operationId);
      if (operation?.state !== InventoryDurableOperationState.Applying) return operation;
      // A conforming adapter need not duplicate the event already retained in its Applying plan.
      const { event: _duplicatedEvent, ...planOnly } = operation;
      return planOnly;
    });
    const inventory = createTestInventory(storage);
    const original = await inventory.stock.receive({
      /** Ordinary receipt precedes the discovered movement. */
      operationId: "plan-only-receipt",
      /** Original physical receipt time. */
      occurredAtEpochMs: time0,
      /** Exact original partition. */
      to: loosePosition("plan-only-store"),
      /** Leave sufficient stock for the movement and later correction. */
      amount: stockAmount("5", "piece"),
    });
    const command: InventoryOnceHistoricalRepairInput = {
      /** One identity survives interrupted and completed retries. */
      operationId: "plan-only-repair",
      /** Declare both earlier assertions at this record cut. */
      occurredAtEpochMs: time3,
      /** Preserve the authored explanation in changed-intent checks. */
      reason: "Record a missing piece and its return.",
      /** The return requires the exact cohort created by the earlier assertion. */
      assertions: [{
        /** Own the generated missing-stock cohort. */
        assertionId: "plan-only-missing",
        /** Freeze one ordinary missing-stock command. */
        assert: (plans) => plans.markMissing({
          /** Loss follows receipt. */
          occurredAtEpochMs: time1,
          /** Exact source of the missing piece. */
          from: loosePosition("plan-only-store"),
          /** One physical piece becomes missing. */
          amount: stockAmount("1", "piece"),
        }),
      }, {
        /** Consume the first assertion's output. */
        assertionId: "plan-only-return",
        /** Resolve the retained cohort without reacquiring catalogue definitions. */
        assert: (plans) => plans.place({
          /** Return follows the loss. */
          occurredAtEpochMs: time2,
          /** Preserve the kernel-generated cohort identity across retries. */
          from: plans.outputOf("plan-only-missing"),
          /** Restore the original location. */
          into: "plan-only-store",
          /** Return the entire cohort. */
          amount: stockAmount("1", "piece"),
        }),
      }],
    };
    await expect(inventory.stock.recordHistorical(command)).rejects.toThrow("Interrupted retained historical plan.");
    const applying = await storage.readOperation(command.operationId);
    expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
    expect(applying?.event).toBeUndefined();
    const frozen = applying?.plan?.event ?? applying?.segmentedPlan?.event;
    expect(frozen?.historicalRepair?.assertions).toHaveLength(2);
    /** The interrupted plan has not yet published its event or world revision. */
    const interruptedRepairHead = backing.readSegmentedStockHead();
    /** Both retry and repair must use the retained event without a current world read. */
    const worldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Retained retry loaded the world."));
    try {
      const repaired = await inventory.stock.recordHistorical(command);
      expect(repaired).toEqual({ receipt: applying?.receipt, event: frozen, replayed: true });
      const head = backing.readSegmentedStockHead();
      const completed = await storage.readOperation(command.operationId);
      expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
      expect(completed?.event).toEqual(frozen);
      expect(head).toEqual({
        ...interruptedRepairHead,
        worldRevision: interruptedRepairHead.worldRevision + 1,
        recordSequence: interruptedRepairHead.recordSequence + 1,
      });
      expect(await inventory.stock.recordHistorical(command)).toEqual(repaired);
      await expect(inventory.stock.recordHistorical({ ...command, reason: "Different repair." })).rejects.toThrow("changed intent");
      expect(backing.readSegmentedStockHead()).toEqual(head);
      expect(await storage.readOperation(command.operationId)).toEqual(completed);
      expect(worldRead).not.toHaveBeenCalled();
    } finally {
      worldRead.mockRestore();
    }
    const correction: Parameters<typeof inventory.stock.correct>[0] = {
      /** Correct the original receipt with a distinct retained identity. */
      operationId: "plan-only-correction",
      /** Record the correction after the repaired history. */
      occurredAtEpochMs: time3,
      /** Preserve the actual original receipt as the correction root. */
      correctsEventId: original.event.eventId,
      /** The original delivery contained four rather than five pieces. */
      reason: "Correct the delivered quantity.",
      /** Reuse this replacement from the plan while Applying. */
      replaceWith: (plans) => plans.receive({
        /** Preserve the original receipt time. */
        occurredAtEpochMs: time0,
        /** Preserve its exact physical partition. */
        to: loosePosition("plan-only-store"),
        /** Correct only its received amount. */
        amount: stockAmount("4", "piece"),
      }),
    };
    await expect(inventory.stock.correct(correction)).rejects.toThrow("Interrupted retained historical plan.");
    const correcting = await storage.readOperation(correction.operationId);
    expect(correcting?.state).toBe(InventoryDurableOperationState.Applying);
    expect(correcting?.event).toBeUndefined();
    const correctionEvent = correcting?.plan?.event ?? correcting?.segmentedPlan?.event;
    expect(correctionEvent?.correctionReplacement).toBeDefined();
    /** The correction's first retry must publish one new record before reporting replay. */
    const interruptedCorrectionHead = backing.readSegmentedStockHead();
    const correctionWorldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Correction retry loaded the world."));
    try {
      const corrected = await inventory.stock.correct(correction);
      expect(corrected).toEqual({ receipt: correcting?.receipt, event: correctionEvent, replayed: true });
      const head = backing.readSegmentedStockHead();
      /** Completed state independently proves that the first retry finished its frozen plan. */
      const completed = await storage.readOperation(correction.operationId);
      expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
      expect(completed?.event).toEqual(correctionEvent);
      expect(head).toEqual({
        ...interruptedCorrectionHead,
        worldRevision: interruptedCorrectionHead.worldRevision + 1,
        recordSequence: interruptedCorrectionHead.recordSequence + 1,
      });
      expect(await inventory.stock.correct(correction)).toEqual(corrected);
      expect(backing.readSegmentedStockHead()).toEqual(head);
      expect(await storage.readOperation(correction.operationId)).toEqual(completed);
      expect(correctionWorldRead).not.toHaveBeenCalled();
    } finally {
      correctionWorldRead.mockRestore();
    }
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["plan-only-store"] }))
      .map((position) => position.measurements.primary.quantity)).toEqual([parseQuantity("4", "piece")]);
  });

  it.each([false, true])("keeps unrelated published associations unchanged during a stock-only repair (canonical=%s)", /** Only effective changes introduced by this repair may reconcile the durable graph. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const from = { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "unrelated-parent" };
    const to = { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "unrelated-child" };
    await inventory.stock.recordHistorical({
      operationId: "unrelated-association", occurredAtEpochMs: time2, reason: "Retain the witnessed relation.",
      assertions: [{ assertionId: "unrelated-association-assertion", assert: (plans) => plans.associate({
        occurredAtEpochMs: time1, from, to,
      }) }],
    });
    await inventory.traceability.disassociate({
      operationId: "earlier-association-removal", occurredAtEpochMs: time0, from, to,
    });
    expect(Object.values((await inventory.read.world()).projection.traceability.relations)).toEqual([]);
    const repair = await inventory.stock.recordHistorical({
      operationId: "disjoint-stock-repair", occurredAtEpochMs: time3, reason: "Add only the unrelated missing stock receipt.",
      assertions: [{ assertionId: "disjoint-stock-receipt", assert: (plans) => plans.receive({
        occurredAtEpochMs: time2, to: loosePosition("disjoint-stock"), amount: stockAmount("1", "piece"),
      }) }],
    });
    expect(repair.event.traceabilityChanges).toEqual([]);
    expect(Object.values((await inventory.read.world()).projection.traceability.relations)).toEqual([]);
    const rows = await inventory.read.positions({ itemId: "item-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toEqual({ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "disjoint-stock" });
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });

  it("loads the retained genealogy creator for an indexed repair envelope invalidation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const one = stockAmount("1", "piece");
    /** Each real transformation line names the same lot as its physical stock. */
    const line = (lotId: string) => ({
      position: loosePosition("repair-genealogy", { lotId }), amount: one,
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: lotId },
    });
    const source = await inventory.stock.receive({ operationId: "genealogy-input", occurredAtEpochMs: time0,
      to: line("A").position, amount: one });
    const unrelated = await inventory.stock.receive({ operationId: "genealogy-unrelated", occurredAtEpochMs: time0,
      to: loosePosition("genealogy-unrelated"), amount: one });
    const creator = await inventory.stock.recordHistorical({
      operationId: "genealogy-creator", occurredAtEpochMs: time2, reason: "Retain the earlier lot conversion.",
      assertions: [{ assertionId: "genealogy-conversion", assert: (plans) => plans.transform({
        occurredAtEpochMs: time1, consume: [line("A")], produce: [line("B")],
      }) }],
    });
    const removal = await inventory.stock.recordHistorical({
      operationId: "genealogy-removal", occurredAtEpochMs: time3, reason: "The retained conversion did not occur.",
      assertions: [], omittedAssertionIds: ["genealogy-conversion"],
    });
    expect(removal.event.traceabilityChanges).toHaveLength(1);
    const invalidation = removal.event.traceabilityChanges[0];
    if (invalidation === undefined) throw new Error("Expected one retained genealogy invalidation.");
    expect(invalidation).toMatchObject({
      action: InventoryTraceabilityRelationAction.Invalidate,
      invalidatesCreatedByEventId: creator.event.eventId,
    });
    const relationKey = "relation:" + inventoryTraceabilityRelationIdentity(
      invalidation.kind, invalidation.from, invalidation.to,
    );
    expect(eventQuery.inventoryEventDependencyKeys(removal.event)).toContain(relationKey);
    expect(eventQuery.inventoryEventDependencyIndexKeys(creator.event)).toContain(relationKey);
    const exactRelation = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: [relationKey], limit: 10 });
    expect(exactRelation.events.map((event) => event.eventId)).toEqual([creator.event.eventId, removal.event.eventId]);

    /** Observe the accepted indexed closure, independently of the complete-world snapshot used for planning. */
    const returnedEventIds = new Set<string>();
    const originalQuery = storage.queryInventoryEventsByResourceKeys.bind(storage);
    const query = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      const page = await originalQuery(input);
      for (const event of page.events) returnedEventIds.add(event.eventId);
      return page;
    });
    const broad = vi.spyOn(storage, "queryInventoryEvents").mockRejectedValue(new Error("Repair queried complete history."));
    /** Observe the component actually consumed by planning, not only pages fetched and then discarded. */
    const planner = vi.spyOn(historicalRepairBuilder, "createInventoryHistoricalRepairEvent");
    try {
      const before = storage.readSegmentedStockHead();
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "genealogy-followup", occurredAtEpochMs: time3, reason: "Retain an issue after the omitted conversion.",
        // An explicit anchor needs connected history, unlike a plain change to one balance.
        assertions: [{ assertionId: "genealogy-followup-issue", afterEventId: source.event.eventId, assert: (plans) => plans.issue({
          occurredAtEpochMs: time2, from: line("A").position, amount: one,
        }) }],
      };
      expect((await inventory.stock.planHistorical(input)).valid).toBe(true);
      /** The public plan must pass its accepted indexed component to the replay owner. */
      const plannedInput = planner.mock.lastCall?.[0];
      expect(plannedInput?.operationId).toBe(input.operationId);
      const historyEvents = plannedInput && "historyEvents" in plannedInput ? plannedInput.historyEvents : undefined;
      if (historyEvents === undefined) throw new Error("Repair planner discarded the indexed history component.");
      const plannedEventIds = historyEvents.map((event) => event.eventId);
      expect(plannedEventIds).toContain(creator.event.eventId);
      expect(plannedEventIds).toContain(removal.event.eventId);
      expect(plannedEventIds).not.toContain(unrelated.event.eventId);
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(await storage.readOperation(input.operationId)).toBeUndefined();
      expect(returnedEventIds).toContain(creator.event.eventId);
      expect(returnedEventIds).toContain(removal.event.eventId);
      expect(returnedEventIds).not.toContain(unrelated.event.eventId);
      expect(query.mock.calls.some(([input]) => input.resourceKeys.includes(relationKey))).toBe(true);
      await inventory.stock.recordHistorical(input);
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["repair-genealogy"] })).toEqual([]);
      expect(broad).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      broad.mockRestore();
      planner.mockRestore();
    }
  });


  it.each([false, true].flatMap((canonical) => [false, true].map((delayOpening) => ({ canonical, delayOpening }))))(
    "compares optional-axis shortage coverage while the primary stays funded (canonical=$canonical, delay=$delayOpening)",
    async ({ canonical, delayOpening }) => {
      const item = defineInventoryItem({
        itemId: "coverage-measured", revisionId: "coverage-measured-v1",
        primaryAxis: { axisId: "pieces", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("piece"), requirement: InventoryMeasurementRequirement.Required },
        independentAxes: [{ axisId: "weight", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Optional }],
        reservationAxisId: "pieces", qualifiedDimensions: [],
        tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
      });
      const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
      const backing = createInMemoryInventoryDurableStorage();
      const routed = canonical ? canonicalForwardingStorage(backing) : backing;
      const recorder = createTestInventory(routed, catalog, undefined, InventoryDeficitPolicy.Record);
      const position = { itemId: item.itemId, placementNodeId: "coverage-measured-source" };
      /** Keep primary stock funded while temporal weight shortages change independently. */
      const amount = (pieces: string, kg: string) => measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: kg, unit: "kg" }]);
      await recorder.stock.receive({ operationId: "measured-coverage-early", occurredAtEpochMs: time0, to: position, amount: amount("5", "1") });
      await recorder.stock.receive({ operationId: "measured-coverage-late", occurredAtEpochMs: time0 + 30, to: position, amount: amount("1", "3") });
      const first = await recorder.stock.issue({ operationId: "measured-coverage-first", occurredAtEpochMs: time0 + 10, from: position, amount: amount("1", "2") });
      const second = await recorder.stock.issue({ operationId: "measured-coverage-second", occurredAtEpochMs: time0 + 20, from: position, amount: amount("1", "2") });
      const strict = createTestInventory(routed, catalog);
      const input: Parameters<typeof strict.stock.correct>[0] = {
        operationId: "measured-coverage-correction", occurredAtEpochMs: time2,
        correctsEventId: (delayOpening ? first : second).event.eventId,
        reason: "Classify the optional measured shortage without treating funded primary stock as coverage.",
        replaceWith: (plans) => plans.issue({ occurredAtEpochMs: time0 + (delayOpening ? 25 : 15), from: position, amount: amount("1", "2") }),
      };
      const before = await backing.readWorld();
      const planned = await strict.stock.planCorrection(input);
      expect(await backing.readWorld()).toEqual(before);
      if (!delayOpening) {
        expect(planned).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(strict.stock.correct(input)).rejects.toThrow("negative stock interval");
        expect(await backing.readOperation(input.operationId)).toBeUndefined();
        expect(await backing.readWorld()).toEqual(before);
      } else {
        if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
        expect(planned.impact.deficits).toEqual([]);
        const corrected = await strict.stock.correct(input);
        expect(corrected.event.historicalImpact?.deficits).toEqual([]);
        const after = await backing.readWorld();
        expect(after.revision).toBe(before.revision + 1);
        expect(await strict.stock.correct(input)).toEqual({ ...corrected, replayed: true });
        expect(await backing.readWorld()).toEqual(after);
      }
      const rows = await strict.read.positions({ itemId: item.itemId });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual({ ...position, itemRevisionId: item.revisionId });
      expect(rows[0]?.measurements).toEqual({ primary: { axisId: "pieces", quantity: parseQuantity("4", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("0", "kg") }] });
    },
  );

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record].flatMap((deficitPolicy) =>
      [false, true].map((strictlyEarlier) => ({ canonical, deficitPolicy, strictlyEarlier })))))(
    "keeps retained anchored issues behind their ordinary funding tie (canonical=$canonical, policy=$deficitPolicy, earlier=$strictlyEarlier)",
    async ({ canonical, deficitPolicy, strictlyEarlier }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, deficitPolicy);
      const position = loosePosition("funded-tie-source");
      const one = stockAmount("1", "piece");
      const anchorA = await inventory.stock.receive({ operationId: "funded-tie-A", occurredAtEpochMs: time0 + 10,
        to: loosePosition("funded-tie-A"), amount: one });
      const ordinaryReceipt = await inventory.stock.receive({ operationId: "funded-tie-receipt", occurredAtEpochMs: time0 + (strictlyEarlier ? 5 : 10),
        to: position, amount: one });
      const anchorB = await inventory.stock.receive({ operationId: "funded-tie-B", occurredAtEpochMs: time0 + 10,
        to: loosePosition("funded-tie-B"), amount: one });
      const retained = await inventory.stock.recordHistorical({ operationId: "funded-tie-retained", occurredAtEpochMs: time1,
        reason: "The issue follows its already funded ordinary receipt.",
        assertions: [{ assertionId: "funded-tie-issue", afterEventId: anchorB.event.eventId,
          assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 10, from: position, amount: one }) }],
      });
      const input: InventoryOnceHistoricalRepairInput = { operationId: "funded-tie-insertion", occurredAtEpochMs: time2,
        reason: "An additional receipt occurred after the earlier disjoint anchor.",
        assertions: [{ assertionId: "funded-tie-new-receipt", afterEventId: anchorA.event.eventId,
          assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 10, to: position, amount: one }) }],
      };
      const before = await backing.readWorld();
      const planned = await inventory.stock.planHistorical(input);
      expect(await backing.readWorld()).toEqual(before);
      if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);
      const recorded = await inventory.stock.recordHistorical(input);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      expect(after.projection.events[retained.event.eventId]).toEqual(retained.event);
      /** The new receipt must not hide a retained issue crossing its ordinary funding fact. */
      const effective = expandInventoryCountHistory(
        Object.values(after.projection.events).sort((left, right) => left.recordSequence - right.recordSequence), new Map()
      );
      const sequences = new Map(effective.map((event) => [event.eventId, event.recordSequence]));
      const retainedIssue = retained.event.historicalRepair?.assertions.find(({ assertionId }) => assertionId === "funded-tie-issue");
      if (retainedIssue === undefined) throw new Error("Expected the retained anchored issue.");
      expect(requiredReplaySequence(sequences, ordinaryReceipt.event.eventId))
        .toBeLessThan(requiredReplaySequence(sequences, retainedIssue.event.eventId));
      const rows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["funded-tie-source"] });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual({ ...position, itemRevisionId: "item-a-v2" });
      expect(rows[0]?.measurements).toEqual({ primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] });
      expect(await inventory.stock.recordHistorical(input)).toEqual({ ...recorded, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
    },
  );


  it.each([false, true].flatMap((canonical) =>
    ["later-destination", "no-later-destination", "receipt-after-anchor"].map((order) => ({ canonical, order }))))(
    "keeps a moved transfer's ordinary funding before its own anchor (canonical=$canonical, order=$order)",
    async ({ canonical, order }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
        undefined, undefined, InventoryDeficitPolicy.Reject);
      const one = stockAmount("1", "piece");
      const physicalTime = time0 + 30;
      const source = loosePosition("moved-P"), intermediate = loosePosition("moved-R"), destination = loosePosition("moved-Q");
      const anchorA = await inventory.stock.receive({ operationId: "moved-A", occurredAtEpochMs: physicalTime,
        to: loosePosition("moved-A"), amount: one });
      if (order !== "no-later-destination") await inventory.stock.receive({
        operationId: "moved-Q", occurredAtEpochMs: time0 + 40, to: destination, amount: one,
      });
      const earlyAnchorB = order === "receipt-after-anchor" ? await inventory.stock.receive({
        operationId: "moved-B", occurredAtEpochMs: physicalTime, to: loosePosition("moved-B"), amount: one,
      }) : undefined;
      await inventory.stock.receive({ operationId: "moved-P", occurredAtEpochMs: physicalTime, to: source, amount: one });
      const anchorB = earlyAnchorB ?? await inventory.stock.receive({
        operationId: "moved-B", occurredAtEpochMs: physicalTime, to: loosePosition("moved-B"), amount: one,
      });
      const retainedInput: InventoryOnceHistoricalRepairInput = {
        operationId: "moved-retained", occurredAtEpochMs: time1, reason: "The first transfer followed its own funding anchor.",
        assertions: [{ assertionId: "moved-P-to-R", afterEventId: anchorB.event.eventId,
          assert: (plans) => plans.transfer({ occurredAtEpochMs: physicalTime, from: source, toPlacementNodeId: "moved-R", amount: one }) }],
      };
      if (order === "receipt-after-anchor") {
        const before = await backing.readWorld();
        expect(await inventory.stock.planHistorical(retainedInput)).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(inventory.stock.recordHistorical(retainedInput)).rejects.toThrow("negative stock interval");
        expect(await backing.readWorld()).toEqual(before);
        expect(await backing.readOperation(retainedInput.operationId)).toBeUndefined();
        return;
      }
      const retained = await inventory.stock.recordHistorical(retainedInput);
      expect(retained.event.historicalImpact?.deficits).toEqual([]);
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "moved-insertion", occurredAtEpochMs: time2, reason: "The onward transfer followed the earlier anchor.",
        assertions: [{ assertionId: "moved-R-to-Q", afterEventId: anchorA.event.eventId,
          assert: (plans) => plans.transfer({ occurredAtEpochMs: physicalTime, from: intermediate, toPlacementNodeId: "moved-Q", amount: one }) }],
      };
      const before = await backing.readWorld();
      expect(await inventory.stock.planHistorical(input)).toMatchObject({ valid: true, impact: { deficits: [] } });
      expect(await backing.readWorld()).toEqual(before);
      const recorded = await inventory.stock.recordHistorical(input);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      expect(after.projection.events[retained.event.eventId]).toEqual(retained.event);
      const rows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["moved-P", "moved-R", "moved-Q"] });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual({ ...destination, itemRevisionId: "item-a-v2" });
      expect(rows[0]?.measurements).toEqual({
        primary: { axisId: "pieces", quantity: parseQuantity(order === "later-destination" ? "2" : "1", "piece") }, independent: [],
      });
      expect(await inventory.stock.recordHistorical(input)).toEqual({ ...recorded, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
    },
  );

  it.each([false, true].flatMap((canonical) =>
    ["omit-opening", "delay-opening", "deepen-before-peak"].map((change) => ({ canonical, change }))))(
    "compares retained shortage coverage at each occurrence boundary (canonical=$canonical, change=$change)",
    async ({ canonical, change }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const routed = canonical ? canonicalForwardingStorage(backing) : backing;
      const recorder = createTestInventory(routed, undefined, undefined, InventoryDeficitPolicy.Record);
      const position = loosePosition("coverage-source");
      await recorder.stock.receive({ operationId: "coverage-receipt", occurredAtEpochMs: time0 + 30,
        to: position, amount: stockAmount("2", "piece") });
      const first = await recorder.stock.issue({ operationId: "coverage-first", occurredAtEpochMs: time0 + 10,
        from: position, amount: stockAmount("1", "piece") });
      const second = await recorder.stock.issue({ operationId: "coverage-second", occurredAtEpochMs: time0 + 20,
        from: position, amount: stockAmount("1", "piece") });
      const strict = createTestInventory(routed);
      const input: Parameters<typeof strict.stock.correct>[0] = {
        operationId: "coverage-correction", occurredAtEpochMs: time2,
        correctsEventId: (change === "deepen-before-peak" ? second : first).event.eventId,
        reason: "Compare physical shortage coverage independently of the opening event identity.",
        replaceWith: (plans) => change === "omit-opening" ? plans.omit() : plans.issue({
          occurredAtEpochMs: time0 + (change === "delay-opening" ? 25 : 15),
          from: position, amount: stockAmount("1", "piece"),
        }),
      };
      const before = await backing.readWorld();
      const planned = await strict.stock.planCorrection(input);
      expect(await backing.readWorld()).toEqual(before);
      if (change === "deepen-before-peak") {
        expect(planned).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(strict.stock.correct(input)).rejects.toThrow("negative stock interval");
        expect(await backing.readOperation(input.operationId)).toBeUndefined();
        expect(await backing.readWorld()).toEqual(before);
        return;
      }
      if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);
      const corrected = await strict.stock.correct(input);
      expect(corrected.event.historicalImpact?.deficits).toEqual([]);
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      const rows = await strict.read.positions({ itemId: "item-a", placementNodeIds: ["coverage-source"] });
      if (change === "omit-opening") {
        expect(rows).toHaveLength(1);
        expect(rows[0]?.key).toEqual({ ...position, itemRevisionId: "item-a-v2" });
        expect(rows[0]?.measurements).toEqual({ primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] });
      } else expect(rows).toEqual([]);
      expect(await strict.stock.correct(input)).toEqual({ ...corrected, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
    },
  );

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record].map((deficitPolicy) => ({ canonical, deficitPolicy }))))(
    "preserves earlier measured funding before ordinary anchor ties (canonical=$canonical, policy=$deficitPolicy)",
    async ({ canonical, deficitPolicy }) => {
      const item = defineInventoryItem({
        itemId: "measured", revisionId: "measured-v1",
        primaryAxis: { axisId: "pieces", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("piece"), requirement: InventoryMeasurementRequirement.Required },
        independentAxes: [{ axisId: "weight", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required }],
        reservationAxisId: "pieces", qualifiedDimensions: [],
        tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
      });
      const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId } });
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, deficitPolicy);
      const position = { itemId: item.itemId, placementNodeId: "P" };
      /** Independent measurements expose an invalid intermediate balance if the earlier funding is displaced. */
      const amount = (pieces: string, weight: string) =>
        measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
      await inventory.stock.receive({ operationId: "I5", occurredAtEpochMs: time0 + 5, to: position, amount: amount("1", "10") });
      await inventory.stock.receive({ operationId: "X40", occurredAtEpochMs: time0 + 40, to: position, amount: amount("1", "1") });
      await inventory.stock.issue({ operationId: "B30", occurredAtEpochMs: time0 + 30, from: position, amount: amount("1", "5") });
      const anchor = await inventory.stock.receive({
        operationId: "A20", occurredAtEpochMs: time0 + 20,
        to: { itemId: item.itemId, placementNodeId: "Q" }, amount: amount("1", "1"),
      });
      await inventory.stock.receive({ operationId: "C25", occurredAtEpochMs: time0 + 25, to: position, amount: amount("1", "5") });
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "D30", occurredAtEpochMs: time1,
        reason: "The earlier measured receipt must still precede the retained ordinary issue.",
        assertions: [{
          assertionId: "D30", afterEventId: anchor.event.eventId,
          assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 30, to: position, amount: amount("1", "5") }),
        }],
      };
      const before = await backing.readWorld();
      const planned = await inventory.stock.planHistorical(input);
      expect(await backing.readWorld()).toEqual(before);
      if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);
      const recorded = await inventory.stock.recordHistorical(input);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      expect(await inventory.stock.recordHistorical(input)).toEqual({ ...recorded, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
      const selector = { itemId: item.itemId, placementNodeIds: ["P"] };
      const rows = await inventory.read.positions(selector);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual({ ...position, itemRevisionId: item.revisionId });
      expect(rows[0]?.measurements).toEqual({
        primary: { axisId: "pieces", quantity: parseQuantity("3", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("16", "kg") }],
      });
      await inventory.counts.start({ operationId: "tie-cut-start", countId: "tie-cut", selector, startedAtEpochMs: time0 + 30 });
      await inventory.counts.observe({
        operationId: "tie-cut-observe", countId: "tie-cut", observedAtEpochMs: time0 + 30,
        observations: [{ position: { ...position, itemRevisionId: item.revisionId }, measurements: {
          primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("15", "kg") }],
        } }],
      });
      expect((await inventory.counts.reconcile({
        operationId: "tie-cut-finish", countId: "tie-cut", completedAtEpochMs: time3,
      })).event).toBeUndefined();
    },
  );


  it.each([false, true].flatMap((canonical) => [false, true].flatMap((shared) =>
    [1, 12].map((assertionCount) => ({ canonical, shared, assertionCount })))))(
    "derives replay dependency keys once per entry across anchored assertions (canonical=$canonical, shared=$shared, assertions=$assertionCount)",
    async ({ canonical, shared, assertionCount }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const laterCount = 32;
      const position = loosePosition("anchor-scope");
      /** Durable future receipts remain in place unless their resource conflicts with the earlier assertions. */
      const laterEventIds: string[] = [];
      for (let index = 0; index < laterCount; index += 1) {
        const result = await inventory.stock.receive({
          operationId: "later-" + index, occurredAtEpochMs: time2,
          to: shared && index === laterCount - 1 ? position : loosePosition("disjoint-" + index),
          amount: stockAmount("1", "piece"),
        });
        laterEventIds.push(result.event.eventId);
      }
      const anchor = await inventory.stock.receive({
        operationId: "backdated-anchor", occurredAtEpochMs: time0,
        to: loosePosition("anchor"), amount: stockAmount("1", "piece"),
      });
      const recorded = await inventory.stock.recordHistorical({
        operationId: "anchored-supplies", occurredAtEpochMs: time3,
        reason: "Earlier receipts share one explicit backdated anchor.",
        assertions: Array.from({ length: assertionCount }, (_, index) => ({
          assertionId: "supply-" + index, afterEventId: anchor.event.eventId,
          assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to: position, amount: stockAmount("1", "piece") }),
        })),
      });
      const world = await backing.readWorld();
      const retained = Object.values(world.projection.events).sort((left, right) => left.recordSequence - right.recordSequence);
      /** Count actual dependency derivations during one expansion, separately from fixture admission and projection. */
      const derive = vi.spyOn(eventQuery, "inventoryEventDependencyKeys");
      try {
        const expanded = expandInventoryCountHistory(retained, new Map());
        const sequences = new Map<string, number>();
        for (const event of expanded) sequences.set(event.eventId, event.recordSequence);
        const anchorSequence = requiredReplaySequence(sequences, anchor.event.eventId);
        for (let index = 0; index < laterCount - (shared ? 1 : 0); index += 1) {
          expect(requiredReplaySequence(sequences, laterEventIds[index]!)).toBeLessThan(anchorSequence);
        }
        const assertions = recorded.event.historicalRepair?.assertions;
        if (assertions === undefined) throw new Error("Expected retained anchored supplies.");
        for (const assertion of assertions) {
          const sequence = requiredReplaySequence(sequences, assertion.event.eventId);
          expect(sequence).toBeGreaterThan(anchorSequence);
          if (shared) expect(sequence).toBeLessThan(requiredReplaySequence(sequences, laterEventIds[laterCount - 1]!));
        }
        console.log(JSON.stringify({ canonical, shared, assertionCount, laterCount, dependencyDerivations: derive.mock.calls.length }));
        expect(derive.mock.calls.length).toBeLessThanOrEqual(laterCount + assertionCount + 2);
      } finally {
        derive.mockRestore();
      }
      /** The physical cut includes every earlier assertion and excludes the later shared receipt. */
      const expectedPosition = { ...position, itemRevisionId: "item-a-v2" };
      const expectedMeasurements = {
        primary: { axisId: "pieces", quantity: parseQuantity(String(assertionCount), "piece") }, independent: [],
      };
      const selector = { itemId: "item-a", placementNodeIds: ["anchor-scope"] };
      await inventory.counts.start({ operationId: "cut-start", countId: "cut", selector, startedAtEpochMs: time1 });
      await inventory.counts.observe({
        operationId: "cut-observe", countId: "cut", observedAtEpochMs: time1,
        observations: [{ position: expectedPosition, measurements: expectedMeasurements }],
      });
      const count = await inventory.counts.reconcile({ operationId: "cut-finish", countId: "cut", completedAtEpochMs: time3 });
      expect(count.event).toBeUndefined();
      const rows = await inventory.read.positions(selector);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual(expectedPosition);
      expect(rows[0]?.measurements).toEqual({
        primary: { axisId: "pieces", quantity: parseQuantity(String(assertionCount + (shared ? 1 : 0)), "piece") }, independent: [],
      });
    },
  );


  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record].flatMap((deficitPolicy) =>
      ["provider-first", "provider-last", "nested-last", "issue-first", "unanchored-provider-last",
        "ordinary-anchored-provider-last", "ordinary-anchored-funded", "ordinary-anchored-funded-through-provider",
        "explicit-provider-anchor"].map((order) =>
        ({ canonical, deficitPolicy, order })))))(
    "preserves same-time caller funding around forward prerequisites (canonical=$canonical, policy=$deficitPolicy, order=$order)",
    async ({ canonical, deficitPolicy, order }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(
        canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, deficitPolicy,
      );
      const position = loosePosition("caller-funded");
      const one = stockAmount("1", "piece");
      const ordinaryFunded = order === "ordinary-anchored-funded" || order === "ordinary-anchored-funded-through-provider";
      /** These providers supply the issue position after it in caller order. */
      const providerFundsPosition = order === "unanchored-provider-last" ||
        order === "ordinary-anchored-provider-last" || order === "explicit-provider-anchor" || ordinaryFunded;
      const ordinaryAnchor = order === "ordinary-anchored-provider-last" || ordinaryFunded
        ? await inventory.stock.receive({ operationId: "ordinary-disjoint-anchor", occurredAtEpochMs: time1,
          to: loosePosition("ordinary-anchor"), amount: one }) : undefined;
      /** Other providers constrain order without supplying the stock position under test. */
      const provider: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "provider",
        ...(ordinaryFunded && ordinaryAnchor !== undefined ? { afterEventId: ordinaryAnchor.event.eventId } : {}),
        assert: (plans) => plans.receive({ occurredAtEpochMs: time1,
          to: providerFundsPosition ? position : loosePosition("provider"), amount: one }),
      };
      const intermediate: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "intermediate",
        assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to: loosePosition("intermediate"), amount: one }),
      };
      const seed = await inventory.stock.planHistorical({
        operationId: "caller-funding", occurredAtEpochMs: time2, reason: "Obtain public embedded anchor identities.",
        assertions: [provider, intermediate],
      });
      if (!seed.valid) throw new Error(seed.conflict.message);
      const [providerEvent, intermediateEvent] = seed.event.historicalRepair?.assertions ?? [];
      if (providerEvent === undefined || intermediateEvent === undefined) throw new Error("Expected both public provider identities.");
      /** The receipt precedes the issue in caller order except in the deliberately unfunded control. */
      const receipt: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "receipt",
        afterEventId: order === "nested-last" ? intermediateEvent.event.eventId : providerEvent.event.eventId,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time1,
          to: providerFundsPosition ? loosePosition("provider") : position, amount: one }),
      };
      const issueAnchorId = ordinaryAnchor?.event.eventId ??
        (order === "explicit-provider-anchor" ? providerEvent.event.eventId : undefined);
      const issue: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "issue",
        ...(issueAnchorId === undefined ? {} : { afterEventId: issueAnchorId }),
        assert: (plans) => plans.issue({ occurredAtEpochMs: time1, from: position, amount: one }),
      };
      /** Earlier caller funding may require the later provider as its explicit prerequisite. */
      const fundingReceipt: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "funding-receipt",
        ...(order === "ordinary-anchored-funded-through-provider" ? { afterEventId: providerEvent.event.eventId } : {}),
        assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to: position, amount: one }),
      };
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "caller-funding", occurredAtEpochMs: time2,
        reason: "A prerequisite must not let a later caller's issue overtake its receipt.",
        assertions: order === "provider-first" ? [provider, receipt, issue]
          : order === "nested-last"
            ? [receipt, issue, { ...intermediate, afterEventId: providerEvent.event.eventId }, provider]
          : order === "issue-first" ? [issue, receipt, provider]
          : ordinaryFunded ? [receipt, fundingReceipt, issue, provider] : [receipt, issue, provider],
      };
      const before = await backing.readWorld();
      const planned = await inventory.stock.planHistorical(input);
      expect(await backing.readWorld()).toEqual(before);
      const expectShortage = order === "issue-first" ||
        (providerFundsPosition && order !== "explicit-provider-anchor" && !ordinaryFunded);
      if (expectShortage && deficitPolicy === InventoryDeficitPolicy.Reject) {
        expect(planned).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(inventory.stock.recordHistorical(input)).rejects.toThrow();
        expect(await backing.readWorld()).toEqual(before);
        expect(await backing.readOperation(input.operationId)).toBeUndefined();
        return;
      }
      if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
      /** Equal timestamps retain real caller-ordered deficits, while funded histories must remain deficit-free. */
      const expectedDeficits = expectShortage ? [{
        itemRevisionId: "item-a-v2", position: { ...position, itemRevisionId: "item-a-v2" },
        maximumDeficit: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        startedAtEpochMs: time1, endedAtEpochMs: time1,
        startedByEventId: planned.event.historicalRepair?.assertions.find(({ assertionId }) => assertionId === "issue")?.event.eventId,
        endedByEventId: planned.event.historicalRepair?.assertions.find(
          ({ assertionId }) => assertionId === (providerFundsPosition ? "provider" : "receipt"),
        )?.event.eventId,
      }] : [];
      expect(planned.impact.deficits).toEqual(expectedDeficits);
      const recorded = await inventory.stock.recordHistorical(input);
      expect(recorded.event.historicalImpact?.deficits).toEqual(expectedDeficits);
      const remaining = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["caller-funded"] });
      if (ordinaryFunded) {
        expect(remaining).toHaveLength(1);
        expect(remaining[0]?.key).toEqual({ ...position, itemRevisionId: "item-a-v2" });
        expect(remaining[0]?.measurements).toEqual({
          primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
        });
      } else expect(remaining).toEqual([]);
      const providerRows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["provider"] });
      expect(providerRows).toHaveLength(1);
      expect(providerRows[0]?.key).toEqual({ ...loosePosition("provider"), itemRevisionId: "item-a-v2" });
      expect(providerRows[0]?.measurements).toEqual({
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      });
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      expect(await inventory.stock.recordHistorical(input)).toEqual({ ...recorded, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
    },
  );


  it.each([false, true].flatMap((canonical) =>
    ["missing", "omitted", "cyclic"].map((anchor) => ({ canonical, anchor }))))(
    "rejects unresolved embedded prerequisites without publishing (canonical=$canonical, anchor=$anchor)",
    async ({ canonical, anchor }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      /** Independent receipts let the public planner expose both identities before anchors are attached. */
      const assertions: InventoryOnceHistoricalRepairInput["assertions"] = ["first", "second"].map(
        /** Each receipt has physical stock even when no ordering constraint is needed. */
        (assertionId, index) => ({
          assertionId,
          assert: (plans) => plans.receive({
            occurredAtEpochMs: time0 + (index === 0 ? 10 : 30),
            to: loosePosition(assertionId), amount: stockAmount("1", "piece"),
          }),
        }),
      );
      const seed = {
        operationId: anchor === "cyclic" ? "rejected-anchor" : "anchor-provider",
        occurredAtEpochMs: time1, reason: "Obtain exact public anchor identities.", assertions,
      };
      const plannedSeed = await inventory.stock.planHistorical(seed);
      if (!plannedSeed.valid) throw new Error(plannedSeed.conflict.message);
      const [first, second] = plannedSeed.event.historicalRepair?.assertions ?? [];
      if (first === undefined || second === undefined) throw new Error("Expected both planned receipt identities.");
      if (anchor === "omitted") {
        await inventory.stock.recordHistorical(seed);
        await inventory.stock.recordHistorical({
          operationId: "omit-provider", occurredAtEpochMs: time2,
          reason: "The first receipt did not occur.", assertions: [], omittedAssertionIds: ["first"],
        });
      }
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "rejected-anchor", occurredAtEpochMs: time2,
        reason: "An absent, omitted or circular prerequisite cannot establish causality.",
        assertions: anchor === "cyclic"
          ? [{ ...assertions[0]!, afterEventId: second.event.eventId },
            { ...assertions[1]!, afterEventId: first.event.eventId }]
          : [{ assertionId: "dependent",
            afterEventId: anchor === "omitted" ? first.event.eventId : "inventory:event:absent",
            assert: (plans) => plans.receive({
              occurredAtEpochMs: time0, to: loosePosition("dependent"), amount: stockAmount("1", "piece"),
            }) }],
      };
      const before = await backing.readWorld();
      expect((await inventory.stock.planHistorical(input)).valid).toBe(false);
      expect(await backing.readWorld()).toEqual(before);
      await expect(inventory.stock.recordHistorical(input)).rejects.toThrow();
      expect(await backing.readWorld()).toEqual(before);
      expect(await backing.readOperation(input.operationId)).toBeUndefined();
    },
  );

  it.each([false, true].flatMap((canonical) =>
    ["ordinary", "retained", "bundled", "reversed-bundle"].flatMap((provider) =>
      [10, 30].map((authored) => ({ canonical, provider, authored })))))(
    "resolves delayed embedded anchors at their effective count boundary (canonical=$canonical, provider=$provider, authored=$authored)",
    async ({ canonical, provider, authored }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const source = loosePosition("embedded-source", { serialId: "S" });
      const destination = loosePosition("embedded-destination", { serialId: "S" });
      const one = stockAmount("1", "piece");
      /** One receipt that may already be ordinary, retained in a repair, or part of the new bundle. */
      const receipt: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "provider",
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 30, to: source, amount: one }),
      };
      /** Use only a published or publicly planned event identity for the explicit prerequisite. */
      let anchorEventId: string;
      if (provider === "ordinary") {
        anchorEventId = (await inventory.stock.receive({
          operationId: "ordinary-provider", occurredAtEpochMs: time0 + 30, to: source, amount: one,
        })).event.eventId;
      } else {
        const seed = {
          operationId: provider === "retained" ? "retained-provider" : "embedded-movement",
          occurredAtEpochMs: time1, reason: "Identify the receipt that supplies the serial.",
          assertions: [receipt],
        };
        const planned = await inventory.stock.planHistorical(seed);
        if (!planned.valid) throw new Error(planned.conflict.message);
        const eventId = planned.event.historicalRepair?.assertions[0]?.event.eventId;
        if (eventId === undefined) throw new Error("Expected a public embedded receipt identity.");
        anchorEventId = eventId;
        if (provider === "retained") await inventory.stock.recordHistorical(seed);
      }
      /** The movement may be authored earlier, but the explicit receipt bounds when it can take effect. */
      const movement: InventoryOnceHistoricalRepairInput["assertions"][number] = {
        assertionId: "movement", afterEventId: anchorEventId,
        assert: (plans) => plans.transfer({
          occurredAtEpochMs: time0 + authored, from: source, toPlacementNodeId: "embedded-destination", amount: one,
        }),
      };
      const input: InventoryOnceHistoricalRepairInput = {
        operationId: "embedded-movement", occurredAtEpochMs: time2,
        reason: "Retain the explicit receipt prerequisite without changing authored time.",
        assertions: provider === "bundled" ? [receipt, movement]
          : provider === "reversed-bundle" ? [movement, receipt] : [movement],
      };
      const before = await backing.readWorld();
      const planned = await inventory.stock.planHistorical(input);
      expect(await backing.readWorld()).toEqual(before);
      if (!planned.valid) throw new Error(planned.conflict.code + ": " + planned.conflict.message);
      const committed = await inventory.stock.recordHistorical(input);
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      expect(await inventory.stock.recordHistorical(input)).toEqual({ ...committed, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
      expect(committed.event.historicalRepair?.assertions.find(
        /** Read the dependent assertion independently of bundle position. */
        ({ assertionId }) => assertionId === "movement",
      )).toMatchObject({ afterEventId: anchorEventId, event: { occurredAtEpochMs: time0 + authored } });
      /** Fixture-derived identity and quantity remain independent of live stock and count output. */
      const expectedPosition = { ...destination, itemRevisionId: "item-a-v2" };
      const expectedMeasurements = {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      };
      const selector = { itemId: "item-a", placementNodeIds: ["embedded-destination"] };
      const rows = await inventory.read.positions(selector);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual(expectedPosition);
      expect(rows[0]?.measurements).toEqual(expectedMeasurements);
      for (const cut of [29, 30]) {
        const countId = "embedded-cut-" + cut;
        await inventory.counts.start({ operationId: countId + "-start", countId, selector, startedAtEpochMs: time0 + cut });
        await inventory.counts.observe({ operationId: countId + "-observe", countId, observedAtEpochMs: time0 + cut,
          observations: cut < 30 ? [] : [{ position: expectedPosition, measurements: expectedMeasurements }] });
        const reconciled = await inventory.counts.reconcile({
          operationId: countId + "-finish", countId, completedAtEpochMs: time3,
        });
        expect(reconciled.event).toBeUndefined();
      }
    },
  );



  it.each([false, true].flatMap((canonical) => [false, true].flatMap((dependent) =>
    [1, 2].map((replacementPieces) => ({ canonical, dependent, replacementPieces })))))(
    "compares physical historical intent without publisher receipts (canonical=$canonical, dependent=$dependent, replacementPieces=$replacementPieces)",
    async ({ canonical, dependent, replacementPieces }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const position = loosePosition("physical-receipt");
      const metadata = { document: "source-receipt" };
      const input = { operationId: "physical-receipt", occurredAtEpochMs: time0,
        to: position, amount: stockAmount("1", "piece"), metadata };
      const receipt = await inventory.stock.receive(input);
      const issue = dependent ? await inventory.stock.issue({
        operationId: "dependent-issue", occurredAtEpochMs: time1,
        from: position, amount: stockAmount("1", "piece"),
      }) : undefined;
      const before = await backing.readWorld();
      const receiptOperation = await backing.readOperation(input.operationId);
      expect(before.projection.events[receipt.event.eventId]!.operationReplay).toBeDefined();
      const plan = await inventory.stock.planCorrection({
        operationId: "physical-correction-preview", occurredAtEpochMs: time2,
        correctsEventId: receipt.event.eventId,
        reason: "Compare an identical receipt with a changed-quantity control.",
        replaceWith: (plans) => plans.receive({
          occurredAtEpochMs: time0, to: position,
          amount: stockAmount(String(replacementPieces), "piece"), metadata,
        }),
      });
      expect(plan.valid).toBe(true);
      if (!plan.valid) throw new Error("Expected a valid receipt correction plan.");
      const expectedAffected = replacementPieces === 1 ? [] :
        [receipt.event.eventId, ...(issue === undefined ? [] : [issue.event.eventId])];
      expect([...plan.impact.affectedEventIds].sort()).toEqual(expectedAffected.sort());
      expect(plan.impact.whereaboutsIds).toEqual([]);
      expect(plan.impact.deficits).toEqual([]);
      if (replacementPieces === 1) {
        expect(plan.event.stockEffects).toEqual([]);
      } else {
        expect(plan.event.stockEffects).toHaveLength(1);
        expect(plan.event.stockEffects[0]).toMatchObject({
          position: { ...position, itemRevisionId: "item-a-v2" },
          measurementsDelta: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
          },
        });
      }
      expect(await backing.readWorld()).toEqual(before);
      expect(await backing.readOperation(input.operationId)).toEqual(receiptOperation);
      expect(await backing.readOperation("physical-correction-preview")).toBeUndefined();
      expect(await inventory.stock.receive(input)).toEqual({ ...receipt, replayed: true });
      expect(await backing.readWorld()).toEqual(before);
    },
  );


  it.each([false, true].flatMap((canonical) => [
    { canonical, anchor: "first", amount: 1, valid: true },
    { canonical, anchor: "first", amount: 2, valid: false },
    { canonical, anchor: "blocker", amount: 66, valid: true },
  ]))(
    "bounds tied anchor-chain map lookups without admitting blocked supplies (canonical=$canonical, anchor=$anchor, amount=$amount)",
    async ({ canonical, anchor, amount, valid }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage);
      const position = loosePosition("anchor-chain");
      const one = stockAmount("1", "piece");
      const first = await inventory.stock.receive({
        operationId: "anchor-first", occurredAtEpochMs: time0, to: position, amount: one,
      });
      const blocker = await inventory.stock.receive({
        operationId: "anchor-blocker", occurredAtEpochMs: time0, to: position, amount: one,
      });
      const count = 64;
      const specifications = Array.from({ length: count }, (_, index):
        InventoryOnceHistoricalRepairInput["assertions"][number] => ({
        assertionId: `chain-${index}`,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount: one }),
      }));
      const seed = await inventory.stock.planHistorical({
        operationId: "anchor-chain", occurredAtEpochMs: time1,
        reason: "Obtain the public identities for a tied receipt chain.", assertions: specifications,
      });
      expect(seed.valid).toBe(true);
      if (!seed.valid) throw new Error("Expected a valid receipt-chain plan.");
      const generated = seed.event.historicalRepair?.assertions;
      if (generated === undefined) throw new Error("Expected planned historical assertions.");
      const ids = new Map(generated.map((assertion) => [assertion.assertionId, assertion.event.eventId]));
      expect(ids.size).toBe(count);
      await inventory.stock.recordHistorical({
        operationId: "anchor-chain", occurredAtEpochMs: time1,
        reason: "Retain a receipt chain anchored after the later ordinary tie.",
        assertions: specifications.map((assertion, index) => ({
          ...assertion,
          afterEventId: index === 0 ? blocker.event.eventId : ids.get(`chain-${index - 1}`)!,
        })),
      });
      const before = await storage.readWorld();
      const chainIds = new Set(ids.values());
      const originalGet = Map.prototype.get;
      let chainLookups = 0;
      const counter = vi.spyOn(Map.prototype, "get").mockImplementation(function (
        this: Map<unknown, unknown>, key: unknown
      ): unknown {
        if (typeof key === "string" && chainIds.has(key)) chainLookups += 1;
        return originalGet.call(this, key);
      });
      try {
        const planned = await inventory.stock.planHistorical({
          operationId: "anchor-probe", occurredAtEpochMs: time2,
          reason: "Preserve the exact ordinary anchor boundary.",
          assertions: [{
            assertionId: "probe",
            afterEventId: anchor === "first" ? first.event.eventId : blocker.event.eventId,
            assert: (plans) => plans.issue({
              occurredAtEpochMs: time0, from: position, amount: stockAmount(String(amount), "piece"),
            }),
          }],
        });
        expect(planned.valid).toBe(valid);
        if (!planned.valid) expect(planned.conflict.code).toBe("negative-stock");
      } finally {
        counter.mockRestore();
      }
      expect(await storage.readWorld()).toEqual(before);
      console.info(JSON.stringify({ canonical, anchor, amount, chainLookups, count }));
      expect(chainLookups).toBeGreaterThan(0);
      expect(chainLookups).toBeLessThanOrEqual(40 * count);
    },
  );


  it.each([false, true].flatMap((canonical) => [false, true].map((published) => ({ canonical, published }))))(
    "recovers a published historical retry across catalogue retention (canonical=$canonical, published=$published)",
    async ({ canonical, published }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const catalog = createTabletCatalog();
      const inventory = createTestInventory(storage, catalog);
      await inventory.catalog.publish({ operationId: "initial-catalog", occurredAtEpochMs: time0 });
      const extra = defineScalarInventoryItem({ itemId: "later", revisionId: "later-v1", axisId: "pieces", unit: "piece" });
      const updated = createTestInventory(storage, extendInventoryCatalog({
        catalog, itemRevisions: [extra], activeItemRevisionIds: { later: extra.revisionId },
      }));
      const command: InventoryOnceHistoricalRepairInput = {
        operationId: "racing-repair", occurredAtEpochMs: time2, reason: "Record the earlier delivery.",
        assertions: [{ assertionId: "earlier-delivery",
          assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to: loosePosition("repair"), amount: stockAmount("1", "piece") }) }],
      };
      const readOperation = storage.readOperation.bind(storage);
      let committed: Awaited<ReturnType<typeof inventory.stock.recordHistorical>> | undefined;
      /** Capture the last peer publication before the racing outer retry can return. */
      let peerHead: ReturnType<typeof backing.readSegmentedStockHead> | undefined;
      /** Preserve the exact completed repair row independently of the returned retry result. */
      let peerOperation: Awaited<ReturnType<typeof readOperation>>;
      vi.spyOn(storage, "readOperation").mockImplementationOnce(async (operationId) => {
        const prior = await readOperation(operationId);
        if (published) committed = await inventory.stock.recordHistorical(command);
        await updated.catalog.publish({ operationId: "new-catalog", occurredAtEpochMs: time3 });
        peerHead = backing.readSegmentedStockHead();
        peerOperation = await readOperation(command.operationId);
        return prior;
      });
      if (published) {
        expect(await inventory.stock.recordHistorical(command)).toEqual({ ...committed, replayed: true });
        expect(committed).toBeDefined();
        expect(peerHead).toBeDefined();
        expect(peerOperation?.state).toBe(InventoryDurableOperationState.Completed);
        expect(backing.readSegmentedStockHead()).toEqual(peerHead);
        expect(await readOperation(command.operationId)).toEqual(peerOperation);
        await expect(inventory.stock.recordHistorical({ ...command, reason: "Changed intent." })).rejects.toThrow("changed intent");
        expect(backing.readSegmentedStockHead()).toEqual(peerHead);
        expect(await readOperation(command.operationId)).toEqual(peerOperation);
      } else {
        const recorded = await inventory.stock.recordHistorical(command);
        expect(recorded.replayed).toBe(false);
        expect(recorded.event.historicalRepair?.assertions).toHaveLength(1);
        expect(recorded.event.historicalRepair?.assertions[0]).toMatchObject({
          assertionId: "earlier-delivery",
          event: {
            kind: InventoryEventKind.Receipt,
            stockEffects: [{ itemRevisionId: catalog.activeItem("item-a").revisionId, position: { itemId: "item-a", placementNodeId: "repair" } }],
          },
        });
        expect((await backing.readWorld()).catalog?.itemRevisions).toContainEqual(extra);
        const repairedRows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["repair"] });
        expect(repairedRows.map(/** Check every published key and its exact quantity independently of the returned event. */ ({ key, measurements }) => ({ key, quantity: measurements.primary.quantity })))
          .toEqual([{ key: { itemId: "item-a", itemRevisionId: catalog.activeItem("item-a").revisionId, placementNodeId: "repair" }, quantity: parseQuantity("1", "piece") }]);
        expect(await readOperation(command.operationId)).toMatchObject({
          state: InventoryDurableOperationState.Completed,
          receipt: recorded.receipt, event: recorded.event,
        });
        /** Snapshot actual durable publication before either exact or changed-intent retry. */
        const retryHead = backing.readSegmentedStockHead();
        const completed = await readOperation(command.operationId);
        expect(await inventory.stock.recordHistorical(command)).toEqual({ ...recorded, replayed: true });
        expect(backing.readSegmentedStockHead()).toEqual(retryHead);
        expect(await readOperation(command.operationId)).toEqual(completed);
        await expect(inventory.stock.recordHistorical({ ...command, reason: "Changed intent." })).rejects.toThrow("changed intent");
        expect(backing.readSegmentedStockHead()).toEqual(retryHead);
        expect(await readOperation(command.operationId)).toEqual(completed);
      }
    }
  );


  /** Fresh omitted revision choices are fenced at publication, while explicit revision authority remains stable. */
  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "enforces fresh historical revision authority across activation (canonical=%s, explicit revision=%s)",
    async (canonical, explicitRevision) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const catalog = createTabletCatalog();
      const inventory = createTestInventory(storage, catalog);
      await inventory.catalog.publish({ operationId: "captured-base-catalog", occurredAtEpochMs: time0 });
      /** Keep the unit compatible while changing the active identity that an uncaptured callback would resolve. */
      const nextItem = defineScalarInventoryItem({ itemId: "item-a", revisionId: "item-a-v3", axisId: "pieces", unit: "piece" });
      const updated = createTestInventory(storage, extendInventoryCatalog({
        catalog, itemRevisions: [nextItem], activeItemRevisionIds: { "item-a": nextItem.revisionId },
      }));
      /** The read hook may publish only after the public callback has built its first assertion. */
      let callbackCalls = 0;
      /** Publish the competing catalogue once, before any repair operation is retained. */
      let activatedAfterCapture = false;
      /** Capture the exact peer publication so a rejected fresh command cannot hide any write. */
      let activatedHead: ReturnType<typeof backing.readSegmentedStockHead> | undefined;
      const command: InventoryOnceHistoricalRepairInput = {
        /** One durable repair identity reused after the active revision changes. */
        operationId: "captured-revision-repair",
        /** Time this late receipt assertion is declared. */
        occurredAtEpochMs: time2,
        /** Explain why the earlier physical receipt enters history now. */
        reason: "Record the earlier receipt under its declared revision authority.",
        /** Only an omitted revision depends on the active item selected during callback capture. */
        assertions: [{
          /** Stable assertion identity within the repair envelope. */
          assertionId: "captured-revision-receipt",
          /** Build the receipt before the subsequent operation lookup publishes another revision. */
          assert: (plans) => {
            callbackCalls += 1;
            return plans.receive({ occurredAtEpochMs: time1, to: loosePosition("captured-repair"), amount: stockAmount("1", "piece"),
              ...(explicitRevision ? { itemRevisionId: "item-a-v2" } : {}) });
          },
        }],
      };
      const readOperation = storage.readOperation.bind(storage);
      const race = vi.spyOn(storage, "readOperation").mockImplementation(
        /** Advance the real catalogue after callback capture and before the repair publication starts. */
        async (operationId) => {
          const prior = await readOperation(operationId);
          if (operationId === command.operationId && callbackCalls > 0 && !activatedAfterCapture) {
            expect(prior).toBeUndefined();
            expect(callbackCalls).toBe(1);
            activatedAfterCapture = true;
            await updated.catalog.publish({ operationId: "captured-next-catalog", occurredAtEpochMs: time3 });
            activatedHead = backing.readSegmentedStockHead();
          }
          return prior;
        });
      try {
        if (!explicitRevision) {
          await expect(inventory.stock.recordHistorical(command)).rejects.toThrow(
            "Historical command active item revision changed after its callback was captured.");
          expect(activatedAfterCapture).toBe(true);
          expect(callbackCalls).toBe(1);
          expect(activatedHead).toBeDefined();
          expect(await readOperation(command.operationId)).toBeUndefined();
          expect(backing.readSegmentedStockHead()).toEqual(activatedHead);
          expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["captured-repair"] })).toEqual([]);
          expect((await backing.readWorld()).catalog?.activeItemRevisionIds["item-a"]).toBe(nextItem.revisionId);
          return;
        }
        const recorded = await inventory.stock.recordHistorical(command);
        expect(activatedAfterCapture).toBe(true);
        expect(callbackCalls).toBe(1);
        expect(recorded.replayed).toBe(false);
        expect(recorded.event.historicalRepair?.assertions).toHaveLength(1);
        expect(recorded.event.historicalRepair?.assertions[0]).toMatchObject({
          assertionId: "captured-revision-receipt",
          event: {
            kind: InventoryEventKind.Receipt,
            stockEffects: [{
              itemRevisionId: "item-a-v2",
              position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "captured-repair" },
              measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } },
            }],
          },
        });
        expect((await backing.readWorld()).catalog?.activeItemRevisionIds["item-a"]).toBe(nextItem.revisionId);
        const rows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["captured-repair"] });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.key.itemRevisionId).toBe("item-a-v2");
        expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
        expect(await readOperation(command.operationId)).toMatchObject({
          state: InventoryDurableOperationState.Completed, receipt: recorded.receipt, event: recorded.event,
        });
        const head = backing.readSegmentedStockHead();
        expect(await inventory.stock.recordHistorical(command)).toEqual({ ...recorded, replayed: true });
        expect(backing.readSegmentedStockHead()).toEqual(head);
      } finally {
        race.mockRestore();
      }
    },
  );

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record].flatMap((policy) =>
      [25, 30, 40].map((cut) => ({ canonical, policy, cut })))))(
    "orders delayed assertions before later facts retained ahead of their anchor (canonical=$canonical, policy=$policy, cut=$cut)",
    async ({ canonical, policy, cut }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, policy);
      const one = stockAmount("1", "piece");
      await inventory.placement.move({ operationId: "origin", occurredAtEpochMs: time0, nodeId: "X", into: "A" });
      await inventory.stock.receive({ operationId: "cargo", occurredAtEpochMs: time0, to: loosePosition("X"), amount: one });
      const later = await inventory.placement.move({ operationId: "later", occurredAtEpochMs: time0 + 35, nodeId: "X", into: "B" });
      const anchor = await inventory.stock.receive({ operationId: "anchor", occurredAtEpochMs: time0 + 30,
        to: loosePosition("P"), amount: one });
      const repair = await inventory.stock.recordHistorical({ operationId: "delayed", occurredAtEpochMs: time1,
        reason: "The delayed move preceded the later move despite their durable order.", assertions: [{
          assertionId: "delayed-move", afterEventId: anchor.event.eventId,
          assert: (plans) => plans.placement({ occurredAtEpochMs: time0 + 10, nodeId: "X", toParentNodeId: "C" }),
        }] });
      expect(await inventory.read.placementAncestry("X")).toEqual(["X", "B"]);
      const parent = cut < 30 ? "A" : cut < 35 ? "C" : "B";
      await inventory.counts.start({ operationId: "start", countId: "cut", startedAtEpochMs: time0 + cut,
        selector: { itemId: "item-a", withinPlacementNodeIds: [parent] } });
      await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time0 + cut,
        observations: [{ position: { ...loosePosition("X"), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }] });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time3 })).event).toBeUndefined();
      expect(repair.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 10);
      expect(later.event.occurredAtEpochMs).toBe(time0 + 35);
    }
  );


  it.each([false, true].flatMap((canonical) => [false, true].flatMap((join) =>
    [false, true].flatMap((dependent) => [25, 40].map((cut) => ({ canonical, join, dependent, cut }))))))(
    "uses effective occurrence throughout delayed placement ordering (canonical=$canonical, join=$join, dependent=$dependent, cut=$cut)",
    async ({ canonical, join, dependent, cut }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      await inventory.placement.move({ operationId: "origin", occurredAtEpochMs: time0, nodeId: "X", into: "A" });
      await inventory.stock.receive({ operationId: "cargo", occurredAtEpochMs: time0, to: loosePosition("X"), amount: one });
      await inventory.stock.receive({ operationId: "join-source", occurredAtEpochMs: time0, to: loosePosition("Q"), amount: one });
      const anchor = await inventory.stock.receive({ operationId: "anchor", occurredAtEpochMs: time0 + 30,
        to: loosePosition("P"), amount: one });
      if (join) {
        await inventory.stock.receive({ operationId: "later-join-source", occurredAtEpochMs: time0 + 50,
          to: loosePosition("Q"), amount: one });
      }
      const middle = await inventory.placement.move({ operationId: "middle", occurredAtEpochMs: time0 + 20, nodeId: "X", into: "B" });
      const assertions: InventoryOnceHistoricalRepairInput["assertions"][number][] = [{
        assertionId: "delayed-move", afterEventId: anchor.event.eventId,
        assert: (plans) => plans.placement({ occurredAtEpochMs: time0 + 10, nodeId: "X", toParentNodeId: "C" }),
      }];
      if (dependent) assertions.push({
        assertionId: "middle-cargo", afterEventId: middle.event.eventId,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 24, to: loosePosition("X"), amount: one }),
      });
      const repair = await inventory.stock.recordHistorical({ operationId: "delayed", occurredAtEpochMs: time1,
        reason: "The earlier-authored move followed the explicit anchor.", assertions });
      if (join) {
        await inventory.stock.recordHistorical({ operationId: "join", occurredAtEpochMs: time2,
          reason: "A later transfer joins both predecessor resources.", assertions: [{
            assertionId: "join-transfer",
            assert: (plans) => plans.transfer({ occurredAtEpochMs: time0 + 40,
              from: loosePosition("Q"), toPlacementNodeId: "X", amount: one }),
          }] });
      }
      const parent = cut < 30 ? "B" : "C";
      const quantity = parseQuantity(String(1 + Number(dependent) + Number(join && cut >= 40)), "piece");
      await inventory.counts.start({ operationId: "start", countId: "cut", startedAtEpochMs: time0 + cut,
        selector: { itemId: "item-a", withinPlacementNodeIds: [parent] } });
      await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time0 + cut,
        observations: [{ position: { ...loosePosition("X"), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity }, independent: [] } }] });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time3 })).event).toBeUndefined();
      expect(repair.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 10);
      expect(middle.event.occurredAtEpochMs).toBe(time0 + 20);
    }
  );


  it.each([false, true].flatMap((canonical) => [false, true].flatMap((reverse) =>
    [false, true].map((external) => ({ canonical, reverse, external })))))(
    "closes loaded reverse-anchor edges before the next indexed read (canonical=$canonical, reverse=$reverse, external=$external)",
    async ({ canonical, reverse, external }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      const root = await inventory.stock.receive({ operationId: "reverse-root", occurredAtEpochMs: time0,
        to: loosePosition("reverse-root"), amount: one });
      const specifications = Array.from({ length: 16 }, (_unused, index): InventoryOnceHistoricalRepairInput["assertions"][number] => ({
        assertionId: "chain-" + index,
        /** Distinct physical positions make reverse anchor edges the only connection between assertions. */
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 10 + index,
          to: loosePosition("chain-" + index), amount: one }),
      }));
      const seed = await inventory.stock.planHistorical({ operationId: "chain", occurredAtEpochMs: time1,
        reason: "Obtain actual planned assertion identities.", assertions: specifications });
      if (!seed.valid || seed.event.historicalRepair === undefined) throw new Error("Expected the public chain plan.");
      const ids = new Map(seed.event.historicalRepair.assertions.map((assertion) =>
        [assertion.assertionId, assertion.event.eventId]));
      const anchored = specifications.map((specification, index) => {
        const afterEventId = index === 0 ? root.event.eventId : ids.get("chain-" + (index - 1));
        if (afterEventId === undefined) throw new Error("Missing public chain predecessor.");
        return { ...specification, afterEventId };
      });
      const retained = await inventory.stock.recordHistorical({ operationId: "chain", occurredAtEpochMs: time1,
        reason: "Retain the complete anchored receipt chain.", assertions: reverse ? [...anchored].reverse() : anchored });
      const lastId = ids.get("chain-15");
      if (lastId === undefined) throw new Error("Missing final chain assertion.");
      const child = external ? await inventory.stock.recordHistorical({ operationId: "external-child", occurredAtEpochMs: time2,
        reason: "A later envelope follows the loaded chain.", assertions: [{ assertionId: "external-child", afterEventId: lastId,
          /** Keep another envelope outside the first bundle's in-memory adjacency. */
          assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 40, to: loosePosition("external-child"), amount: one }) }] }) : undefined;
      const before = await backing.readWorld();
      const query = vi.spyOn(backing, "queryInventoryEventsByResourceKeys");
      try {
        const planned = await inventory.stock.planCorrection({ operationId: "reverse-correction", occurredAtEpochMs: time3,
          correctsEventId: root.event.eventId, reason: "Retain reverse dependencies when the root changes.",
          replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 1, to: loosePosition("reverse-root"), amount: one }) });
        expect(planned.valid).toBe(true);
        if (!canonical) {
          let bundleReturns = 0;
          const loaded = new Set<string>();
          for (const result of query.mock.results) {
            if (result.type !== "return") throw new Error("Expected a completed resource query.");
            for (const event of (await result.value).events) {
              loaded.add(event.eventId);
              if (event.eventId === retained.event.eventId) bundleReturns += 1;
            }
          }
          expect(bundleReturns).toBeGreaterThan(0);
          // One bounded read finds the anchor before the closure reads the bundle and any external tail provider.
          expect(bundleReturns).toBeLessThanOrEqual(external ? 4 : 3);
          // Each closure step that reaches a placement also checks it once for an out-of-order fact.
          expect(query).toHaveBeenCalledTimes(external ? 7 : 5);
          expect(query.mock.calls.flatMap(([input]) => input.resourceKeys)).toContain("dep:anchored-to:" + lastId);
          if (child !== undefined) expect(loaded.has(child.event.eventId)).toBe(true);
        }
      } finally {
        query.mockRestore();
      }
      expect(await backing.readWorld()).toEqual(before);
    }
  );


  it.each([false, true].flatMap((canonical) =>
    [false, true].flatMap((unrelatedRepair) =>
      [false, true].flatMap((earlier) => [20, 50].map((cut) => ({ canonical, unrelatedRepair, earlier, cut }))))))(
    "uses corrected physical time at a count cut independently of unrelated repairs (canonical=$canonical, repair=$unrelatedRepair, earlier=$earlier, cut=$cut)",
    async ({ canonical, unrelatedRepair, earlier, cut }) => {
      for (const policy of [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject]) {
        const backing = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(
          canonical ? canonicalForwardingStorage(backing) : backing, createTabletCatalog(), undefined, policy
        );
        const to = loosePosition("corrected-count");
        const originalAt = time0 + (earlier ? 30 : 10);
        const replacementAt = time0 + (earlier ? 10 : 30);
        const root = await inventory.stock.receive({
          operationId: "original-count-receipt", occurredAtEpochMs: originalAt, to, amount: stockAmount("1", "piece"),
        });
        await inventory.stock.correct({
          operationId: "correct-count-receipt", occurredAtEpochMs: time0 + 40,
          correctsEventId: root.event.eventId, reason: "Retain the actual arrival time.",
          replaceWith: (plans) => plans.receive({ occurredAtEpochMs: replacementAt, to, amount: stockAmount("1", "piece") }),
        });
        if (unrelatedRepair) {
          await inventory.stock.recordHistorical({
            operationId: "disjoint-count-repair", occurredAtEpochMs: time0 + 41, reason: "Record an unrelated delivery.",
            assertions: [{ assertionId: "disjoint-count-receipt",
              /** A separate pool must not change the corrected meaning used by this count. */
              assert: (plans) => plans.receive({
                occurredAtEpochMs: time0 + 5, to: loosePosition("elsewhere"), amount: stockAmount("1", "piece"),
              }) }],
          });
        }
        const selector = { itemId: "item-a", placementNodeIds: ["corrected-count"] };
        const observations = replacementAt > time0 + cut ? [] : [{
          position: { ...to, itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        }];
        await inventory.counts.start({ operationId: "corrected-count-start", countId: "corrected-count",
          selector, startedAtEpochMs: time0 + cut });
        await inventory.counts.observe({ operationId: "corrected-count-observe", countId: "corrected-count",
          observedAtEpochMs: time0 + cut, observations });
        expect((await inventory.counts.reconcile({ operationId: "corrected-count-reconcile", countId: "corrected-count",
          completedAtEpochMs: time3 })).event).toBeUndefined();
        expect((await inventory.read.positions(selector))[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
        const retained = (await backing.readWorld()).projection.events[root.event.eventId];
        expect(retained?.occurredAtEpochMs).toBe(originalAt);
      }
    }
  );

  it.each([false, true].flatMap((canonical) =>
    ["bundle", "reversed-bundle", "separate"].map((order) => ({ canonical, order }))))(
    "keeps receipt before issue at the same delayed anchor (canonical=$canonical, order=$order)",
    async ({ canonical, order }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      const anchor = await inventory.stock.receive({
        operationId: "delay-anchor", occurredAtEpochMs: time0 + 30, to: loosePosition("delay-anchor"), amount: one,
      });
      const assertions: InventoryOnceHistoricalRepairInput["assertions"] = [
        { assertionId: "delayed-receipt", afterEventId: anchor.event.eventId,
          /** The receipt physically precedes the issue but shares its later prerequisite. */
          assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 10, to: loosePosition("delayed-stock"), amount: one }) },
        { assertionId: "delayed-issue", afterEventId: anchor.event.eventId,
          /** The same anchor delays both assertions without reversing their physical order. */
          assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 20, from: loosePosition("delayed-stock"), amount: one }) },
      ];
      if (order === "separate") {
        for (const [index, assertion] of assertions.entries()) {
          await inventory.stock.recordHistorical({ operationId: "delayed-" + index, occurredAtEpochMs: time2,
            reason: "Retain receipt-before-issue ordering at one delayed anchor.", assertions: [assertion] });
        }
      } else {
        await inventory.stock.recordHistorical({ operationId: "delayed-bundle", occurredAtEpochMs: time2,
          reason: "Retain receipt-before-issue ordering at one delayed anchor.",
          assertions: order === "reversed-bundle" ? [...assertions].reverse() : assertions });
      }
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["delayed-stock"] })).toEqual([]);
      const world = await backing.readWorld();
      const occurrence = new Map<string, number>();
      const expanded = expandInventoryCountHistory(
        Object.values(world.projection.events).sort((a, b) => a.recordSequence - b.recordSequence), occurrence
      );
      const receiptIndex = expanded.findIndex((event) => event.kind === InventoryEventKind.Receipt &&
        event.stockEffects.some((effect) => effect.position.placementNodeId === "delayed-stock"));
      const issueIndex = expanded.findIndex((event) => event.kind === InventoryEventKind.Issue &&
        event.stockEffects.some((effect) => effect.position.placementNodeId === "delayed-stock"));
      expect(receiptIndex).toBeGreaterThanOrEqual(0);
      expect(issueIndex).toBeGreaterThan(receiptIndex);
      expect(occurrence.get(expanded[receiptIndex]!.eventId)).toBe(time0 + 30);
      expect(occurrence.get(expanded[issueIndex]!.eventId)).toBe(time0 + 30);
    }
  );

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject].flatMap((policy) =>
      [false, true].flatMap((correctFirst) => [1, 2].map((received) => ({ canonical, policy, correctFirst, received }))))))(
    "includes corrected funding with its anchored count debit (canonical=$canonical, policy=$policy, correctFirst=$correctFirst, received=$received)",
    async ({ canonical, policy, correctFirst, received }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(
        canonical ? canonicalForwardingStorage(backing) : backing, createTabletCatalog(), undefined, policy
      );
      const position = { ...loosePosition("corrected-funding"), itemRevisionId: "item-a-v2" };
      const root = await inventory.stock.receive({ operationId: "funding-root", occurredAtEpochMs: time0 + 30,
        to: loosePosition("corrected-funding"), amount: stockAmount("1", "piece") });
      /** Correct the physical receipt while retaining the original event and later envelope. */
      const correct = () => inventory.stock.correct({ operationId: "retime-funding", occurredAtEpochMs: time2,
        correctsEventId: root.event.eventId, reason: "The receipt arrived earlier with its known quantity.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 10, to: loosePosition("corrected-funding"),
          amount: stockAmount(String(received), "piece") }) });
      if (correctFirst) await correct();
      const repair = await inventory.stock.recordHistorical({ operationId: "funded-debit", occurredAtEpochMs: time2,
        reason: "The issue followed the actual receipt.", assertions: [{ assertionId: "funded-issue",
          afterEventId: root.event.eventId,
          /** Preserve the authored issue time even when the anchor's occurrence is corrected. */
          assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 15, from: loosePosition("corrected-funding"),
            amount: stockAmount("1", "piece") }) }] });
      if (!correctFirst) await correct();
      const selector = { itemId: "item-a", placementNodeIds: ["corrected-funding"] };
      const expected = parseQuantity(String(received - 1), "piece");
      const observations = received === 1 ? [] : [{ position,
        measurements: { primary: { axisId: "pieces", quantity: expected }, independent: [] } }];
      await inventory.counts.start({ operationId: "funding-count-start", countId: "funding-count",
        selector, startedAtEpochMs: time0 + 20 });
      await inventory.counts.observe({ operationId: "funding-count-observe", countId: "funding-count",
        observedAtEpochMs: time0 + 20, observations });
      expect((await inventory.counts.reconcile({ operationId: "funding-count-reconcile", countId: "funding-count",
        completedAtEpochMs: time3 })).event).toBeUndefined();
      expect((await inventory.read.positions(selector)).map((row) => ({ key: row.key, measurements: row.measurements })))
        .toEqual(observations.map((row) => ({ key: row.position, measurements: row.measurements })));
      expect(root.event.occurredAtEpochMs).toBe(time0 + 30);
      expect(repair.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 15);
    }
  );

  it.each([false, true])("keeps anchored receipt age independent of the anchor's record order (canonical=%s)", async (canonical) => {
    for (const anchorFirst of [false, true]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      /** Record the same physical anchor before or after the later receipt. */
      const receiveAnchor = () => inventory.stock.receive({
        operationId: "age-anchor", occurredAtEpochMs: time0, to: loosePosition("unrelated-anchor"), amount: one,
      });
      const earlierAnchor = anchorFirst ? await receiveAnchor() : undefined;
      await inventory.stock.receive({
        operationId: "later-receipt", occurredAtEpochMs: time2, to: loosePosition("aged-stock"), amount: one,
      });
      const anchor = earlierAnchor ?? await receiveAnchor();
      await inventory.stock.recordHistorical({
        operationId: "earlier-receipt", occurredAtEpochMs: time3, reason: "Record the receipt after its known physical anchor.",
        assertions: [{
          assertionId: "receipt", afterEventId: anchor.event.eventId,
          /** Retain the actual earlier arrival time. */
          assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to: loosePosition("aged-stock"), amount: one }),
        }],
      });
      const plan = await inventory.read.planAllocation({
        selector: { itemId: "item-a", placementNodeIds: ["aged-stock"] },
        amount: one, method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
      });
      expect(plan.lines[0]?.layerStartedAtEpochMs).toBe(time1);
      expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["aged-stock"] }))[0]?.measurements.primary.quantity)
        .toEqual(parseQuantity("2", "piece"));
    }
  });

  it("replays a native repair published after its initial operation lookup", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "initialize-raced-catalog", occurredAtEpochMs: time0,
      to: loosePosition("raced-receipt"), amount: stockAmount("2", "piece"),
    });
    const command: InventoryOnceHistoricalRepairInput = {
      operationId: "raced-historical-repair", occurredAtEpochMs: time2, reason: "Record a missed debit.",
      assertions: [{ assertionId: "raced-debit", assert: (plan) => plan.issue({
        occurredAtEpochMs: time1, from: loosePosition("raced-receipt"), amount: stockAmount("1", "piece"),
      }) }],
    };
    const readOperation = storage.readOperation.bind(storage);
    const segmentedCommit = vi.spyOn(storage, "commitSegmentedStockEvent");
    const winner: { result?: Awaited<ReturnType<typeof inventory.stock.recordHistorical>> } = {};
    vi.spyOn(storage, "readOperation").mockImplementationOnce(async (operationId) => {
      const stale = await readOperation(operationId);
      expect(stale).toBeUndefined();
      winner.result = await inventory.stock.recordHistorical(command);
      return stale;
    });
    const retry = await inventory.stock.recordHistorical(command);
    expect(winner.result?.replayed).toBe(false);
    const winnerCommit = segmentedCommit.mock.calls.findIndex(([input]) => input.operationId === command.operationId);
    const commitResult = segmentedCommit.mock.results[winnerCommit];
    if (commitResult?.type !== "return") throw new Error("Expected the winning segmented commit to return a receipt.");
    const segmentedReceipt = await commitResult.value;
    expect(segmentedReceipt).toMatchObject({ event: { eventId: winner.result?.event.eventId } });
    expect(retry).toEqual({ ...winner.result, replayed: true });
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["raced-receipt"] }))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity("1", "piece"));
  });

  it.each(["matching", "changed", "absent"] as const)("settles the last historical publication conflict from retained intent (%s)", async (outcome) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "contended-receipt", occurredAtEpochMs: time0,
      to: loosePosition("contended-store"), amount: stockAmount("5", "piece"),
    });
    /** Repeat one command; only the peer may state another reason. */
    const execute = (reason: string) => inventory.stock.recordHistorical({
      operationId: "contended-repair", occurredAtEpochMs: time2, reason,
      assertions: [{ assertionId: "contended-debit", assert: (plan) => plan.issue({
        occurredAtEpochMs: time1, from: loosePosition("contended-store"), amount: stockAmount("1", "piece"),
      }) }],
    });
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    /** Peer publications use the real commit and are not interrupted themselves. */
    let publishingPeer = false;
    /** Attempts that lost to a peer. */
    let conflicts = 0;
    vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(async (input) => {
      if (publishingPeer) return commit(input);
      const before = storage.readSegmentedStockHead();
      conflicts += 1;
      publishingPeer = true;
      if (conflicts === 8 && outcome !== "absent") {
        await execute(outcome === "matching" ? "Record a missed debit." : "Record another debit.");
      } else {
        await inventory.stock.receive({
          operationId: "contending-receipt-" + conflicts, occurredAtEpochMs: time1,
          to: loosePosition("other-store"), amount: stockAmount("1", "piece"),
        });
      }
      publishingPeer = false;
      // The peer won after this caller checked for a retained operation, so its publication reports the conflict.
      throw new InventoryWorldRevisionConflictError(before.worldRevision, storage.readSegmentedStockHead().worldRevision);
    });
    const command = execute("Record a missed debit.");
    if (outcome === "matching") {
      const retained = await command;
      expect(retained.replayed).toBe(true);
      expect(retained.receipt).toEqual((await storage.readOperation("contended-repair"))?.receipt);
    } else {
      await expect(command).rejects.toThrow(outcome === "changed" ? "changed intent" : "could not capture a stable revision");
    }
    expect(conflicts).toBe(8);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["contended-store"] }))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity(outcome === "absent" ? "5" : "4", "piece"));
  });

  /** Dependency reads belong to the same retained-operation recovery as planning. */
  it.each([
    ["historical", true], ["historical", false], ["correction", true], ["correction", false],
  ] as const)("recovers only a published peer when dependency lookup fails (%s, published=%s)", async (kind, published) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const original = await inventory.stock.receive({
      operationId: "lookup-receipt", occurredAtEpochMs: time0,
      to: loosePosition("lookup-store"), amount: stockAmount("5", "piece"),
    });
    /** Repeat the same durable intent for the caller, its peer and the later exact retry. */
    const execute = () => kind === "historical"
      ? inventory.stock.recordHistorical({
          operationId: "lookup-command", occurredAtEpochMs: time2, reason: "Record a missed issue.",
          assertions: [{ assertionId: "lookup-issue", assert: (plan) => plan.issue({
            occurredAtEpochMs: time1, from: loosePosition("lookup-store"), amount: stockAmount("1", "piece"),
          }) }],
        })
      : inventory.stock.correct({
          operationId: "lookup-command", occurredAtEpochMs: time2, reason: "Correct the received amount.",
          correctsEventId: original.event.eventId,
          replaceWith: (plan) => plan.receive({
            occurredAtEpochMs: time0, to: loosePosition("lookup-store"), amount: stockAmount("4", "piece"),
          }),
        });
    const lookupError = new Error("Journal lookup unavailable.");
    /** The peer's receipt exists only when it completed during the failed read. */
    let peer: Awaited<ReturnType<typeof execute>> | undefined;
    const lookup = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementationOnce(async () => {
      if (published) peer = await execute();
      throw lookupError;
    });
    try {
      if (published) {
        const recovered = await execute();
        expect(peer?.replayed).toBe(false);
        expect(recovered).toEqual({ ...peer, replayed: true });
      } else {
        await expect(execute()).rejects.toBe(lookupError);
        expect(await storage.readOperation("lookup-command")).toBeUndefined();
        /** The callback and native admission reads succeed. Only the recovery lookup fails as well. */
        const operation = vi.spyOn(storage, "readOperation").mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
          .mockRejectedValue(new Error("Concurrent operation lookup unavailable."));
        lookup.mockImplementationOnce(() => { throw lookupError; });
        await expect(execute()).rejects.toBe(lookupError);
        expect(operation).toHaveBeenCalledTimes(3);
        operation.mockRestore();
        expect((await execute()).replayed).toBe(false);
      }
      expect(lookup).toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["lookup-store"] }))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity("4", "piece"));
  });

  it.each([
    [false, "none"], [true, "none"],
    [false, "receipt"], [true, "receipt"],
    [false, "transfer"], [true, "transfer"],
  ] as const)("preserves explicit stock ties (canonical=%s, predecessor=%s)", async (canonical, dependent) => {
    for (const barrier of [false, true]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const source = loosePosition("tied-stock");
      const one = stockAmount("1", "piece");
      const anchor = await inventory.stock.receive({
        operationId: "anchor", occurredAtEpochMs: time1, to: loosePosition("tie-anchor"), amount: one,
      });
      if (barrier) await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time2, to: source, amount: one });
      const feeder = dependent === "transfer" ? loosePosition("tied-feeder") : source;
      const equal = await inventory.stock.receive({ operationId: "equal", occurredAtEpochMs: time1, to: feeder, amount: one });
      if (dependent !== "none") {
        await inventory.stock.recordHistorical({
          operationId: "tied-dependent", occurredAtEpochMs: time3, reason: "Record an arrival after the tied receipt.",
          assertions: [{ assertionId: "tied-dependent", afterEventId: equal.event.eventId, assert: (plan) =>
            dependent === "transfer"
              ? plan.transfer({ occurredAtEpochMs: time1, from: feeder, toPlacementNodeId: "tied-stock", amount: one })
              : plan.receive({ occurredAtEpochMs: time1, to: source, amount: one }) }],
        });
      }
      const repair: InventoryOnceHistoricalRepairInput = {
        operationId: "tie-issue", occurredAtEpochMs: time3, reason: "Issue at the selected historical tie.",
        assertions: [{ assertionId: "tie-issue", afterEventId: anchor.event.eventId, assert: (plan) => plan.issue({
          occurredAtEpochMs: time1, from: source, amount: one,
        }) }],
      };
      if (dependent === "transfer") {
        // The earlier repair envelope can use its own disjoint anchor and fund this envelope.
        await expect(inventory.stock.planHistorical(repair)).resolves.toMatchObject({ valid: true });
        const recorded = await inventory.stock.recordHistorical(repair);
        expect(recorded.event.historicalImpact?.deficits).toEqual([]);
        continue;
      }
      await expect(inventory.stock.planHistorical(repair)).resolves.toMatchObject({ valid: false });
      await expect(inventory.stock.recordHistorical(repair)).rejects.toThrow();
      expect(await backing.readOperation(repair.operationId)).toBeUndefined();
      const [assertion] = repair.assertions;
      if (assertion === undefined) throw new Error("Expected the tied issue assertion.");
      await expect(inventory.stock.planHistorical({
        ...repair, assertions: [{ ...assertion, afterEventId: equal.event.eventId }],
      })).resolves.toMatchObject({ valid: true });
    }
  });

  it.each([false, true])("respects a receipt's prerequisite even when its cut has no later same-bin event (canonical: %s)", async (canonical) => {
    for (const later of [false, true]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      const source = loosePosition("stock");
      const receiptAnchor = await inventory.stock.receive({
        operationId: "receipt-anchor", occurredAtEpochMs: later ? time2 : time0, to: loosePosition("receipt-anchor"), amount: one,
      });
      const issueAnchor = await inventory.stock.receive({
        operationId: "issue-anchor", occurredAtEpochMs: time1, to: loosePosition("issue-anchor"), amount: one,
      });
      await inventory.stock.recordHistorical({
        operationId: "linked-receipt", occurredAtEpochMs: time3, reason: "Record a late receipt.",
        assertions: [{ assertionId: "linked-receipt", afterEventId: receiptAnchor.event.eventId, assert: (plan) => plan.receive({
          occurredAtEpochMs: time0, to: source, amount: one,
        }) }],
      });
      const repair: InventoryOnceHistoricalRepairInput = {
        operationId: "linked-issue", occurredAtEpochMs: time3, reason: "Record a late issue.",
        assertions: [{ assertionId: "linked-issue", afterEventId: issueAnchor.event.eventId, assert: (plan) => plan.issue({
          occurredAtEpochMs: time1, from: source, amount: one,
        }) }],
      };
      const planned = await inventory.stock.planHistorical(repair);
      expect(planned.valid).toBe(!later);
      if (later) {
        expect(planned).toMatchObject({ conflict: { code: "negative-stock" } });
        await expect(inventory.stock.recordHistorical(repair)).rejects.toThrow();
        expect(await backing.readOperation(repair.operationId)).toBeUndefined();
      } else {
        expect((await inventory.stock.recordHistorical(repair)).replayed).toBe(false);
      }
    }
  });

  it.each([false, true])("checks active assertion identity outside the touched stock pool (canonical: %s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    /** Build the same assertion identity for independent stock pools. */
    function repair(operationId: string, bin: string): InventoryOnceHistoricalRepairInput {
      return {
        operationId, occurredAtEpochMs: time2, reason: "Record a missed receipt.",
        assertions: [{ assertionId: "missed-receipt", assert: (plan) => plan.receive({
          occurredAtEpochMs: time1, to: loosePosition(bin, { lotId: bin }), amount: stockAmount("1", "piece"),
        }) }],
      };
    }
    await inventory.stock.recordHistorical(repair("first", "A"));
    const duplicate = repair("duplicate", "B");
    await expect(inventory.stock.planHistorical(duplicate)).resolves.toMatchObject({
      valid: false, conflict: { code: "duplicate-assertion" },
    });
    await expect(inventory.stock.recordHistorical(duplicate)).rejects.toThrow("already exists");
    expect(await backing.readOperation("duplicate")).toBeUndefined();
    await inventory.stock.recordHistorical({
      operationId: "omit-first", occurredAtEpochMs: time3, reason: "Remove the misidentified receipt.",
      assertions: [], omittedAssertionIds: ["missed-receipt"],
    });
    await expect(inventory.stock.planHistorical(duplicate)).resolves.toMatchObject({ valid: true });
    expect((await inventory.stock.recordHistorical(duplicate)).replayed).toBe(false);
  });

  it.each([
    { canonical: false, policy: InventoryDeficitPolicy.Reject },
    { canonical: true, policy: InventoryDeficitPolicy.Reject },
    { canonical: false, policy: InventoryDeficitPolicy.Record },
    { canonical: true, policy: InventoryDeficitPolicy.Record },
  ])("uses late-recorded earlier stock after a same-time anchor ($canonical, $policy)", async ({ canonical, policy }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, policy);
    const source = loosePosition("funding");
    const one = stockAmount("1", "piece");
    const anchor = await inventory.stock.receive({
      operationId: "same-time-anchor", occurredAtEpochMs: time1, to: loosePosition("anchor"), amount: one,
    });
    await inventory.stock.receive({
      operationId: "late-recorded-funding", occurredAtEpochMs: time0, to: source, amount: one,
    });
    const repair: InventoryOnceHistoricalRepairInput = {
      operationId: "same-time-anchored-issue", occurredAtEpochMs: time2, reason: "Backfill the funded issue.",
      assertions: [{
        assertionId: "issue", afterEventId: anchor.event.eventId,
        /** Issue at the anchor's time with stock that physically arrived earlier. */
        assert: (plans) => plans.issue({ occurredAtEpochMs: time1, from: source, amount: one }),
      }],
    };
    expect(await inventory.stock.planHistorical(repair)).toMatchObject({ valid: true, impact: { deficits: [] } });
    const recorded = await inventory.stock.recordHistorical(repair);
    expect(recorded.event.historicalImpact?.deficits).toEqual([]);
    expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["funding"] })).toEqual([]);
  });

  it("retains a settling transfer when correction omits its last positive source layer", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const lotId = "SETTLING-LOT";
    const from = loosePosition("settling-transfer-source", { lotId });
    const to = loosePosition("settling-transfer-destination", { lotId });
    const amount = stockAmount("2", "piece");
    const receipt = await inventory.stock.receive({
      operationId: "settling-transfer-receipt", occurredAtEpochMs: time0, to: from, amount,
    });
    await inventory.stock.issue({
      operationId: "settling-transfer-prior-deficit", occurredAtEpochMs: time0, from: to, amount,
    });
    const transfer = await inventory.stock.transfer({
      operationId: "settling-transfer", occurredAtEpochMs: time1, from,
      toPlacementNodeId: "settling-transfer-destination", amount: stockAmount("3", "piece"),
    });
    expect(transfer.event.positiveLayerProvenanceTransfers).toMatchObject([{ from, to }]);
    const correction = await inventory.stock.correct({
      operationId: "omit-settling-transfer-receipt", occurredAtEpochMs: time2,
      correctsEventId: receipt.event.eventId, reason: "The receipt did not occur.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(correction.event.historicalImpact?.deficits).toMatchObject([{
      position: from, maximumDeficit: { primary: { quantity: parseQuantity("2", "piece") } },
    }]);
    const world = await inventory.read.world();
    expect(world.projection.events[transfer.event.eventId]).toEqual(transfer.event);
    expect(await inventory.read.positions({ itemId: from.itemId, lotIds: [lotId] })).toMatchObject([{
      key: from, measurements: { primary: { quantity: parseQuantity("-2", "piece") } },
    }]);
  });

  it("retains a mixed transfer witness while exposing the shortage from an earlier corrected receipt", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const from = loosePosition("historical-transfer-source", { lotId: "TRANSFER-LOT" });
    const receipt = await inventory.stock.receive({
      operationId: "historical-transfer-receipt", occurredAtEpochMs: time0, to: from, amount: stockAmount("2", "piece"),
    });
    const transfer = await inventory.stock.transfer({
      operationId: "historical-mixed-transfer", occurredAtEpochMs: time1,
      from, toPlacementNodeId: "historical-transfer-destination", amount: stockAmount("3", "piece"),
    });
    expect(transfer.event.unwitnessedStockMovements).toMatchObject([{
      measurements: { primary: { quantity: parseQuantity("1", "piece") } },
    }]);
    const correction = await inventory.stock.correct({
      operationId: "historical-transfer-receipt-correction", occurredAtEpochMs: time2,
      reason: "The receipt was one piece smaller than recorded.", correctsEventId: receipt.event.eventId,
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: from, amount: stockAmount("1", "piece") }),
    });
    expect(correction.event.historicalImpact?.deficits).toMatchObject([{
      position: { lotId: from.lotId }, maximumDeficit: { primary: { quantity: parseQuantity("1", "piece") } },
    }]);
    const world = await inventory.read.world();
    expect(world.projection.events[transfer.event.eventId]).toEqual(transfer.event);
    const destination = await inventory.read.planAllocation({
      selector: { itemId: from.itemId, lotIds: ["TRANSFER-LOT"], placementNodeIds: ["historical-transfer-destination"] },
      amount: stockAmount("2", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
    });
    expect(destination.lines).toMatchObject([{ layerStartedAtEpochMs: time0, allocatedPrimary: parseQuantity("2", "piece") }]);
  });
  /** A later redundant move still contributes its retained parent-node definition. */
  it("preserves placement metadata when an earlier correction makes a later move redundant", () => {
    const catalog = createTabletCatalog();
    const early = commitInventoryEvent(
      createInventoryPlacementEvent({
        catalog,
        operationId: "metadata-replay-initial-placement",
        occurredAtEpochMs: time0,
        nodeId: "METADATA-REPLAY-BOX",
        toParentNodeId: "METADATA-REPLAY-OLD",
      }),
      time0,
      1
    );
    const later = commitInventoryEvent(
      createInventoryPlacementEvent({
        catalog,
        operationId: "metadata-replay-later-move",
        occurredAtEpochMs: time1,
        nodeId: "METADATA-REPLAY-BOX",
        fromParentNodeId: "METADATA-REPLAY-OLD",
        toParentNodeId: "METADATA-REPLAY-NEW",
        parent: {
          category: "shelf",
          acceptsPlacement: true,
        },
      }),
      time1,
      2
    );
    const projection = projectInventoryEvents({
      catalog,
      events: [early, later],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(
      projection.placementNodes["METADATA-REPLAY-NEW"]?.definition.category
    ).toBe("shelf");

    // The corrected earlier move now places the box directly in the later target.
    const replacement = createInventoryPlacementEvent({
      catalog,
      operationId: "metadata-replay-corrected-initial-placement",
      occurredAtEpochMs: time0,
      nodeId: "METADATA-REPLAY-BOX",
      toParentNodeId: "METADATA-REPLAY-NEW",
    });
    const replay = replayInventoryHistoricalScenario({
      catalog,
      projection,
      // An explicitly undefined history still selects the complete projection.
      sourceEvents: undefined,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      rootReplacement: {
        rootEventId: early.eventId,
        replacement,
      },
    });
    const retained = replay.effectiveEvents.find(
      /** Identify the later metadata assertion even if its move was rebased away. */
      (event) => event.eventId === later.eventId
    );
    expect(retained?.kind).toBe(InventoryEventKind.PlacementNodeMetadata);
    expect(retained?.placementChanges).toEqual([]);
    expect(retained?.placementNodeDefinitions).toEqual(later.placementNodeDefinitions);
    expect(
      replay.projection.placementNodes["METADATA-REPLAY-NEW"]?.definition.category
    ).toBe("shelf");
    expect(
      replay.projection.placementNodeRootEventIdByNodeId["METADATA-REPLAY-NEW"]
    ).toBe(later.eventId);
    expect(
      replay.projection.placement.relationByNodeId["METADATA-REPLAY-BOX"]?.parentNodeId
    ).toBe("METADATA-REPLAY-NEW");
    expect(
      projection.placement.relationByNodeId["METADATA-REPLAY-BOX"]?.parentNodeId
    ).toBe("METADATA-REPLAY-NEW");

    // The same current kernel correction planner must retain that separate
    // later metadata root when deriving and applying the published delta.
    const correction = commitInventoryEvent(
      createInventoryCorrectionEvent({
        catalog,
        projection,
        historyEvents: undefined,
        operationId: "metadata-replay-root-correction",
        occurredAtEpochMs: time3,
        correctsEventId: early.eventId,
        reason: "The original box was placed directly into the new shelf.",
        replacement,
      }, InventoryDeficitPolicy.Reject),
      time3,
      3
    );
    const published = applyInventoryCommittedEvent({
      catalog,
      state: projection,
      event: correction,
      deficitPolicy: InventoryDeficitPolicy.Reject,
    }).state;
    expect(
      published.placementNodes["METADATA-REPLAY-NEW"]?.definition.category
    ).toBe("shelf");
    expect(
      published.placementNodeRootEventIdByNodeId["METADATA-REPLAY-NEW"]
    ).toBe(later.eventId);
    expect(published).toEqual(projectInventoryEvents({
      catalog,
      events: [early, later, correction],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    }));
  });

  /** A smaller negative interval from the same retained issue is improvement, not new exposure. */
  it("accepts a smaller retained deficit from the same issue root while rejecting growth", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const recorder = createTestInventory(
      storage,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    const root = await recorder.stock.issue({
      operationId: "shrink-existing-deficit-root",
      occurredAtEpochMs: time0,
      from: loosePosition("historical-shortage"),
      amount: stockAmount("5", "piece"),
    });
    const strict = createTestInventory(storage);
    const correction = {
      operationId: "shrink-existing-deficit-correction",
      occurredAtEpochMs: time3,
      correctsEventId: root.event.eventId,
      reason: "Four pieces were actually issued, not five.",
      replaceWith: (plans: Parameters<typeof strict.stock.correct>[0]["replaceWith"] extends
        (plans: infer Plans) => unknown ? Plans : never) =>
        plans.issue({
          occurredAtEpochMs: time0,
          from: loosePosition("historical-shortage"),
          amount: stockAmount("4", "piece"),
        }),
    };
    const proposed = await strict.stock.planCorrection(correction);
    expect(proposed.valid).toBe(true);
    if (!proposed.valid) throw new Error(proposed.conflict.message);
    expect(proposed.impact.deficits).toEqual([]);
    const committed = await strict.stock.correct(correction);
    expect(committed.event.historicalImpact?.deficits).toEqual([]);
    expect(
      (await strict.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity.amountMinor
    ).toBe(-4);
    expect((await strict.stock.correct(correction)).replayed).toBe(true);

    const worsening = await strict.stock.planCorrection({
      ...correction,
      operationId: "grow-existing-deficit-correction",
      reason: "An inaccurate proposal that would deepen the prior deficit.",
      replaceWith: (plans) =>
        plans.issue({
          occurredAtEpochMs: time0,
          from: loosePosition("historical-shortage"),
          amount: stockAmount("6", "piece"),
        }),
    });
    expect(worsening).toMatchObject({
      valid: false,
      conflict: { code: "negative-stock" },
    });

  });

  it("allows a Reject-policy correction that does not change a retained recorded deficit", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const recorder = createTestInventory(
      storage,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await recorder.stock.issue({
      operationId: "retained-deficit-initial-issue",
      occurredAtEpochMs: time0,
      from: loosePosition("historical-shortage"),
      amount: stockAmount("5", "piece"),
    });
    const unrelated = await recorder.stock.receive({
      operationId: "retained-deficit-unrelated-receipt",
      occurredAtEpochMs: time1,
      to: loosePosition("historical-shortage"),
      amount: stockAmount("8", "piece"),
    });

    // A new strict facade over the same supported persisted stock must prevent
    // new deficits, not misclassify the already-recorded shortage as new.
    const strict = createTestInventory(storage);
    const corrected = await strict.stock.planCorrection({
      operationId: "retained-deficit-safe-correction",
      occurredAtEpochMs: time3,
      correctsEventId: unrelated.event.eventId,
      reason: "Receipt was seven pieces, still sufficient to close the old shortage.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time1,
          to: loosePosition("historical-shortage"),
          amount: stockAmount("7", "piece"),
        }),
    });
    if (!corrected.valid) throw new Error(corrected.conflict.code + ": " + corrected.conflict.message);
    expect(corrected.valid).toBe(true);
    expect(corrected.event.historicalImpact?.deficits).toEqual([]);

    const stillUnsafe = await strict.stock.planCorrection({
      operationId: "retained-deficit-worsened-correction",
      occurredAtEpochMs: time3,
      correctsEventId: unrelated.event.eventId,
      reason: "This would leave the old shortage unresolved.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time1,
          to: loosePosition("historical-shortage"),
          amount: stockAmount("4", "piece"),
        }),
    });
    expect(stillUnsafe).toMatchObject({
      valid: false,
      conflict: { code: "negative-stock" },
    });

    // An interval can retain its old peak and still become MORE negative now.
    // Reject must not mistake a worsened current shortage for unchanged history.
    const openStorage = createInMemoryInventoryDurableStorage();
    const openRecorder = createTestInventory(
      openStorage,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await openRecorder.stock.issue({
      operationId: "ongoing-deficit-initial-issue",
      occurredAtEpochMs: time0,
      from: loosePosition("ongoing-shortage"),
      amount: stockAmount("5", "piece"),
    });
    const partialRepayment = await openRecorder.stock.receive({
      operationId: "ongoing-deficit-partial-receipt",
      occurredAtEpochMs: time1,
      to: loosePosition("ongoing-shortage"),
      amount: stockAmount("3", "piece"),
    });
    const strictOnOpen = createTestInventory(openStorage);
    const improvement = await strictOnOpen.stock.planCorrection({
      operationId: "ongoing-deficit-improves-correction",
      occurredAtEpochMs: time3,
      correctsEventId: partialRepayment.event.eventId,
      reason: "A little more was received, reducing the old shortage.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time1,
          to: loosePosition("ongoing-shortage"),
          amount: stockAmount("4", "piece"),
        }),
    });
    expect(improvement.valid).toBe(true);
    if (!improvement.valid) throw new Error(improvement.conflict.message);
    expect(improvement.impact.deficits).toEqual([]);

    const worsening = await strictOnOpen.stock.planCorrection({
      operationId: "ongoing-deficit-worsened-correction",
      occurredAtEpochMs: time3,
      correctsEventId: partialRepayment.event.eventId,
      reason: "The already open shortage would become worse.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time1,
          to: loosePosition("ongoing-shortage"),
          amount: stockAmount("2", "piece"),
        }),
    });
    expect(worsening).toMatchObject({
      valid: false,
      conflict: { code: "negative-stock" },
    });
    const before = await strictOnOpen.read.world();
    const positions = await strictOnOpen.read.positions({ itemId: "item-a", placementNodeIds: ["ongoing-shortage"] });
    const segment = createInMemoryInventorySegmentedPositionStore({ positions, revision: before.revision });
    const event = commitInventoryEvent(improvement.event, time3, before.projection.lastRecordSequence + 1);
    const expected = applyInventoryCommittedEvent({
      catalog: createTabletCatalog(), state: before.projection, event, deficitPolicy: InventoryDeficitPolicy.Reject,
    }).state;
    expect(segment.applyStockEffects({
      expectedRevision: before.revision, nextRevision: before.revision + 1, event,
      deficitPolicy: InventoryDeficitPolicy.Reject,
    })).toMatchObject({ revision: before.revision + 1 });
    expect(segment.materialize().positions).toEqual(expected.positions);
  });

  it("publishes eligible repair and correction envelopes without the canonical coordinator", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const root = await inventory.stock.receive({
      operationId: "historical-fast-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("fast-store"),
      amount: stockAmount("5", "piece"),
    });
    // Materialize the seed before guarding the later state-dependent operations.
    await inventory.read.world();
    const begin = vi.spyOn(storage, "begin").mockRejectedValue(
      new Error("Eligible historical envelope used canonical coordinator.")
    );
    try {
      const repair = await inventory.stock.recordHistorical({
        operationId: "historical-fast-repair",
        occurredAtEpochMs: time3,
        reason: "One piece was briefly missing and returned.",
        assertions: [
          {
            assertionId: "historical-fast-missing",
            assert: (plans) =>
              plans.markMissing({
                occurredAtEpochMs: time1,
                from: loosePosition("fast-store"),
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "historical-fast-found",
            assert: (plans) =>
              plans.place({
                occurredAtEpochMs: time2,
                from: plans.outputOf("historical-fast-missing"),
                into: "fast-store",
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(repair.event.stockEffects).toEqual([]);
      expect(begin).not.toHaveBeenCalled();

      const correction = await inventory.stock.correct({
        operationId: "historical-fast-correction",
        occurredAtEpochMs: time3,
        correctsEventId: root.event.eventId,
        reason: "The original receipt contained four pieces.",
        replaceWith: (plans) =>
          plans.receive({
            occurredAtEpochMs: time0,
            to: loosePosition("fast-store"),
            amount: stockAmount("4", "piece"),
          }),
      });
      expect(correction.event.kind).toBe(InventoryEventKind.Correction);
      expect(begin).not.toHaveBeenCalled();
      expect(
        (
          await inventory.read.positions({
            itemId: "item-a",
            placementNodeIds: ["fast-store"],
          })
        )[0]?.measurements.primary.quantity.amountMinor
      ).toBe(4);
    } finally {
      begin.mockRestore();
    }
  });

  it("declines a stale segmented historical plan without publishing it", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    const root = await inventory.stock.receive({
      operationId: "historical-stale-root",
      occurredAtEpochMs: time0,
      to: loosePosition("stale-store"),
      amount: stockAmount("2", "piece"),
    });
    const before = await inventory.read.world();
    const plan = await inventory.stock.planCorrection({
      operationId: "historical-stale-correction",
      occurredAtEpochMs: time2,
      correctsEventId: root.event.eventId,
      reason: "Only one piece was received.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("stale-store"),
          amount: stockAmount("1", "piece"),
        }),
    });
    expect(plan.valid).toBe(true);
    if (!plan.valid) throw new Error(plan.conflict.message);

    await inventory.stock.receive({
      operationId: "historical-stale-racing-receipt",
      occurredAtEpochMs: time1,
      to: loosePosition("other-store"),
      amount: stockAmount("1", "piece"),
    });
    const committed = await storage.commitSegmentedStockEvent({
      catalogRoot: storage.readSegmentedStockHead().catalogRoot,
      operationId: plan.event.operationId,
      intentFingerprint: "historical-stale-intent",
      recordedAtEpochMs: time3,
      expectedWorldRevision: before.revision,
      expectedRecordSequence: before.projection.lastRecordSequence,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      event: plan.event,
    });
    expect(committed).toBeUndefined();
    expect(
      (await inventory.read.events({
        kinds: [InventoryEventKind.Correction],
      })).events
    ).toEqual([]);
  });

  it("does not mutate segmented stock when journal validation rejects", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    await inventory.stock.receive({
      operationId: "segmented-journal-reject-root",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    const beforeWorld = await inventory.read.world();
    const plan = await inventory.stock.planHistorical({
      operationId: "segmented-journal-reject-stock",
      occurredAtEpochMs: time3,
      reason: "Build one net-zero missing-to-found repair.",
      assertions: [
        {
          assertionId: "segmented-journal-reject-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "segmented-journal-reject-found",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time2,
              from: plans.outputOf("segmented-journal-reject-missing"),
              into: "store",
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(plan.valid).toBe(true);
    if (!plan.valid || plan.event.historicalRepair === undefined) {
      throw new Error("Expected one valid historical repair plan.");
    }
    expect(plan.event.stockEffects).toEqual([]);
    const beforeSegment = storage.readPositionSegment().materialize();
    const beforeSegmentRevision = storage.readPositionSegment().revision();
    const invalidEvent = {
      ...plan.event,
      historicalRepair: {
        ...plan.event.historicalRepair,
        omittedAssertionIds: ["assertion-that-does-not-exist"],
      },
    };

    await expect(
      storage.commitSegmentedStockEvent({
        catalogRoot: storage.readSegmentedStockHead().catalogRoot,
        operationId: invalidEvent.operationId,
        intentFingerprint: "segmented-journal-reject-stock-intent",
        recordedAtEpochMs: time3,
        expectedWorldRevision: beforeWorld.revision,
        expectedRecordSequence: beforeWorld.projection.lastRecordSequence,
        deficitPolicy: InventoryDeficitPolicy.Reject,
        event: invalidEvent,
      })
    ).rejects.toThrow("omits unknown assertion");

    expect(storage.readPositionSegment().revision()).toBe(
      beforeSegmentRevision
    );
    expect(storage.readPositionSegment().materialize()).toEqual(beforeSegment);
    expect((await storage.readWorld()).revision).toBe(beforeWorld.revision);
    expect(
      await storage.readOperation(invalidEvent.operationId)
    ).toBeUndefined();
  });

  it("does not mutate segmented placement when journal validation rejects", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    await inventory.placement.define({
      operationId: "segmented-placement-source-definition",
      occurredAtEpochMs: time0,
      nodeId: "SEGMENTED-SOURCE",
      placementNode: { category: "cart", acceptsPlacement: true },
    });
    await inventory.placement.define({
      operationId: "segmented-placement-target-definition",
      occurredAtEpochMs: time0,
      nodeId: "SEGMENTED-TARGET",
      placementNode: { category: "room", acceptsPlacement: true },
    });
    const beforeWorld = await inventory.read.world();
    const beforePositions = storage.readPositionSegment().materialize();
    const beforePositionRevision = storage.readPositionSegment().revision();
    const beforePlacement = storage.readPlacementSegment().materialize();
    const beforePlacementRevision = storage.readPlacementSegment().revision();
    const journal = Reflect.get(storage, "eventJournal") as {
      /** Side-effect-free journal append validation owned by the reference adapter. */
      validateAppend(event: unknown): void;
    };
    const validate = vi.spyOn(journal, "validateAppend").mockImplementation(
      /** Simulate one future journal invariant rejecting before publication. */
      () => {
        throw new Error("synthetic journal rejection");
      }
    );
    try {
      await expect(
        storage.commitSegmentedPlacementChange({
          operationId: "segmented-placement-rejected",
          intentFingerprint: "segmented-placement-rejected-intent",
          catalogRoot: storage.readSegmentedStockHead().catalogRoot,
          recordedAtEpochMs: time2,
          occurredAtEpochMs: time1,
          nodeId: "SEGMENTED-SOURCE",
          toParentNodeId: "SEGMENTED-TARGET",
          expectedParent: null,
        })
      ).rejects.toThrow("synthetic journal rejection");
    } finally {
      validate.mockRestore();
    }

    expect(storage.readPositionSegment().revision()).toBe(
      beforePositionRevision
    );
    expect(storage.readPositionSegment().materialize()).toEqual(beforePositions);
    expect(storage.readPlacementSegment().revision()).toBe(
      beforePlacementRevision
    );
    expect(storage.readPlacementSegment().materialize()).toEqual(
      beforePlacement
    );
    expect((await storage.readWorld()).revision).toBe(beforeWorld.revision);
    expect(
      await storage.readOperation("segmented-placement-rejected")
    ).toBeUndefined();
  });

  it("does not publish canonical hot state when journal validation rejects", async () => {
    const storage = createInMemoryInventoryDurableStorage({
      /** Presence of this no-op failpoint keeps the operation on the staged coordinator path. */
      failpoint: () => undefined,
    });
    const inventory = createTestInventory(storage);
    const beforeWorld = await inventory.read.world();
    const beforePositions = storage.readPositionSegment().materialize();
    const beforePositionRevision = storage.readPositionSegment().revision();
    const beforePlacement = storage.readPlacementSegment().materialize();
    const beforePlacementRevision = storage.readPlacementSegment().revision();
    const journal = Reflect.get(storage, "eventJournal") as {
      /** Side-effect-free journal append validation owned by the reference adapter. */
      validateAppend(event: unknown): void;
    };
    const validate = vi.spyOn(journal, "validateAppend").mockImplementation(
      /** Simulate one journal invariant rejecting before canonical publication. */
      () => {
        throw new Error("synthetic canonical journal rejection");
      }
    );
    try {
      await expect(
        inventory.stock.receive({
          operationId: "canonical-journal-rejected",
          occurredAtEpochMs: time0,
          to: loosePosition("store"),
          amount: stockAmount("1", "piece"),
        })
      ).rejects.toThrow("synthetic canonical journal rejection");
    } finally {
      validate.mockRestore();
    }

    expect(storage.readPositionSegment().revision()).toBe(
      beforePositionRevision
    );
    expect(storage.readPositionSegment().materialize()).toEqual(beforePositions);
    expect(storage.readPlacementSegment().revision()).toBe(
      beforePlacementRevision
    );
    expect(storage.readPlacementSegment().materialize()).toEqual(
      beforePlacement
    );
    expect((await storage.readWorld()).revision).toBe(beforeWorld.revision);
    expect((await inventory.read.events()).events).toEqual([]);
  });

  it("publishes a correction with same-item claims and preserves the open-count path", async () => {
    {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage);
      const root = await inventory.stock.receive({
        operationId: "historical-reservation-root",
        occurredAtEpochMs: time0,
        to: loosePosition("reservation-store"),
        amount: stockAmount("2", "piece"),
      });
      await inventory.reservations.reserve({
        reservationId: "historical-reservation",
        operationId: "historical-reservation:create",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a" },
        requested: parseQuantity("2", "piece"),
        createdAtEpochMs: time1,
      });
      const begin = vi.spyOn(storage, "begin");
      try {
        await inventory.stock.correct({
          operationId: "historical-reservation-correction",
          occurredAtEpochMs: time2,
          correctsEventId: root.event.eventId,
          reason: "Only one piece was received.",
          replaceWith: (plans) =>
            plans.receive({
              occurredAtEpochMs: time0,
              to: loosePosition("reservation-store"),
              amount: stockAmount("1", "piece"),
            }),
        });
        expect(begin).not.toHaveBeenCalled();
        expect((await inventory.read.reservationFeasibility()).groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
      } finally {
        begin.mockRestore();
      }
    }

    {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage);
      const root = await inventory.stock.receive({
        operationId: "historical-count-root",
        occurredAtEpochMs: time0,
        to: loosePosition("count-store"),
        amount: stockAmount("2", "piece"),
      });
      await inventory.counts.start({
        countId: "historical-active-count",
        operationId: "historical-active-count:start",
        selector: { itemId: "item-a" },
        startedAtEpochMs: time1,
      });
      const begin = vi.spyOn(storage, "begin");
      try {
        await inventory.stock.correct({
          operationId: "historical-count-correction",
          occurredAtEpochMs: time2,
          correctsEventId: root.event.eventId,
          reason: "Only one piece was received.",
          replaceWith: (plans) =>
            plans.receive({
              occurredAtEpochMs: time0,
              to: loosePosition("count-store"),
              amount: stockAmount("1", "piece"),
            }),
        });
        expect(begin).not.toHaveBeenCalled();
      } finally {
        begin.mockRestore();
      }
    }
  });

  it("rebuilds correction and historical-repair envelopes to the exact published projection", async () => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog);
    const root = await inventory.stock.receive({
      operationId: "historical-rebuild-root",
      occurredAtEpochMs: time0,
      to: loosePosition("rebuild-store"),
      amount: stockAmount("4", "piece"),
    });
    await inventory.stock.recordHistorical({
      operationId: "historical-rebuild-repair",
      occurredAtEpochMs: time3,
      reason: "One piece was temporarily missing and recovered.",
      assertions: [
        {
          assertionId: "historical-rebuild-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("rebuild-store"),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "historical-rebuild-found",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time2,
              from: plans.outputOf("historical-rebuild-missing"),
              into: "rebuild-store",
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    await inventory.stock.correct({
      operationId: "historical-rebuild-correction",
      occurredAtEpochMs: time3,
      correctsEventId: root.event.eventId,
      reason: "The opening receipt contained three pieces.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("rebuild-store"),
          amount: stockAmount("3", "piece"),
        }),
    });
    const world = await inventory.read.world();
    const rebuilt = projectInventoryEvents({
      catalog,
      events: Object.values(world.projection.events),
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(rebuilt).toEqual(world.projection);
  });

  it("plans conflicts without writes and commits one atomic missing-to-found repair", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "historical-repair-receive-ten",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("10", "piece"),
    });
    await inventory.stock.issue({
      operationId: "historical-repair-issue-nine",
      occurredAtEpochMs: time3,
      from: loosePosition("store"),
      amount: stockAmount("9", "piece"),
    });
    const before = await inventory.read.world();

    const invalid = await inventory.stock.planHistorical({
      operationId: "historical-repair-missing-only",
      occurredAtEpochMs: time3,
      reason: "Two pieces likely fell from the cart and were temporarily unaccounted for.",
      assertions: [
        {
          assertionId: "cart-missing-two",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("2", "piece"),
            }),
        },
      ],
    });
    expect(invalid).toMatchObject({
      valid: false,
      basedOnWorldRevision: before.revision,
      conflict: { code: "negative-stock" },
    });
    expect((await inventory.read.world()).revision).toBe(before.revision);

    const repairInput = {
      operationId: "historical-repair-missing-and-found",
      occurredAtEpochMs: time3,
      reason: "Two pieces fell from the cart and were returned before later issue.",
      assertions: [
        {
          assertionId: "cart-missing-two",
          assert: (plans: Parameters<typeof inventory.stock.planHistorical>[0]["assertions"][number]["assert"] extends (plans: infer Plans) => unknown ? Plans : never) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("2", "piece"),
            }),
        },
        {
          assertionId: "cart-found-two",
          assert: (plans: Parameters<typeof inventory.stock.planHistorical>[0]["assertions"][number]["assert"] extends (plans: infer Plans) => unknown ? Plans : never) =>
            plans.place({
              occurredAtEpochMs: time2,
              from: plans.outputOf("cart-missing-two"),
              into: "store",
              amount: stockAmount("2", "piece"),
            }),
        },
      ],
    };
    const planned = await inventory.stock.planHistorical(repairInput);
    expect(planned.valid).toBe(true);
    if (!planned.valid) throw new Error(planned.conflict.message);
    expect(planned.event.kind).toBe(InventoryEventKind.HistoricalRepair);
    expect(planned.event.stockEffects).toEqual([]);
    expect(planned.event.historicalRepair?.assertions).toHaveLength(2);
    expect(planned.impact.deficits).toEqual([]);
    expect((await inventory.read.world()).revision).toBe(before.revision);

    const committed = await inventory.stock.recordHistorical(repairInput);
    expect(committed.event.kind).toBe(InventoryEventKind.HistoricalRepair);
    expect(committed.event.historicalRepair).toEqual(
      planned.event.historicalRepair
    );
    expect(committed.event.historicalImpact).toEqual(planned.impact);
    expect(
      (await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(1);
    expect(await inventory.read.whereabouts()).toEqual([]);
    const history = await inventory.read.whereaboutsHistory({
      actions: [InventoryWhereaboutsAction.HistoricallyRepaired],
      resolved: true,
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.itemIds).toEqual(["item-a"]);
    expect(history[0]?.history[0]?.actions).toEqual(
      expect.arrayContaining([
        InventoryWhereaboutsAction.HistoricallyRepaired,
        InventoryWhereaboutsAction.MarkedMissing,
        InventoryWhereaboutsAction.Placed,
      ])
    );

    const replay = await inventory.stock.recordHistorical(repairInput);
    expect(replay.replayed).toBe(true);
    await expect(
      inventory.stock.recordHistorical({
        ...repairInput,
        reason: "Changed retry intent.",
      })
    ).rejects.toThrow("changed intent");
  });

  it("does not fabricate a cohort reclassification from unrelated assertions in one historical repair", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "historical-cohort-unrelated-seed",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("4", "piece"),
    });
    const repair = await inventory.stock.recordHistorical({
      operationId: "historical-cohort-unrelated-repair",
      occurredAtEpochMs: time3,
      reason: "Record one missing piece and a separate receipt from another source.",
      assertions: [
        {
          assertionId: "historical-cohort-one-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "historical-unrelated-receipt",
          assert: (plans) =>
            plans.receive({
              occurredAtEpochMs: time2,
              to: loosePosition("unrelated-store"),
              amount: stockAmount("2", "piece"),
            }),
        },
      ],
    });
    expect(repair.event.historicalRepair?.assertions).toHaveLength(2);

    const lifecycles = await inventory.read.whereaboutsHistory({
      actions: [InventoryWhereaboutsAction.HistoricallyRepaired],
    });
    expect(lifecycles).toHaveLength(1);
    const cohort = lifecycles[0];
    if (cohort === undefined) throw new Error("Missing repaired whereabouts cohort.");
    const repairActions = cohort.history.find(
      (entry) => entry.event.eventId === repair.event.eventId
    )?.actions;
    expect(repairActions).toEqual([
      InventoryWhereaboutsAction.HistoricallyRepaired,
      InventoryWhereaboutsAction.MarkedMissing,
    ]);
    expect(
      await inventory.read.whereaboutsHistory({
        whereaboutsIds: [cohort.whereaboutsId],
        actions: [InventoryWhereaboutsAction.Reclassified],
      })
    ).toEqual([]);
  });

  it("preserves a recorded serialized deficit interval when correcting a later unrelated serial receipt under Reject", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const recorder = createTestInventory(
      storage,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    const serial = loosePosition("serial-store", { serialId: "RECORDED-OLD-SHORTAGE" });
    await recorder.stock.issue({
      operationId: "recorded-old-serial-shortage",
      occurredAtEpochMs: time0,
      from: serial,
      amount: stockAmount("1", "piece"),
    });
    await recorder.stock.receive({
      operationId: "settle-old-serial-shortage",
      occurredAtEpochMs: time1,
      to: serial,
      amount: stockAmount("1", "piece"),
    });
    const later = await recorder.stock.receive({
      operationId: "later-separate-serial-receipt",
      occurredAtEpochMs: time2,
      to: serial,
      amount: stockAmount("1", "piece"),
    });

    // The previously recorded negative interval remains unchanged. Only the
    // later positive receipt's placement was wrong, so no new shortfall exists.
    const strict = createTestInventory(storage);
    const plan = await strict.stock.planCorrection({
      operationId: "correct-later-serial-placement",
      occurredAtEpochMs: time3,
      correctsEventId: later.event.eventId,
      reason: "The received serial was placed in the adjacent bin.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time2,
          to: loosePosition("adjacent-bin", { serialId: "RECORDED-OLD-SHORTAGE" }),
          amount: stockAmount("1", "piece"),
        }),
    });
    if (!plan.valid) throw new Error(plan.conflict.code + ": " + plan.conflict.message);
    expect(plan.valid).toBe(true);
    expect(plan.event.historicalImpact?.deficits).toEqual([]);

    const corrected = await strict.stock.correct({
      operationId: "correct-later-serial-placement",
      occurredAtEpochMs: time3,
      correctsEventId: later.event.eventId,
      reason: "The received serial was placed in the adjacent bin.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time2,
          to: loosePosition("adjacent-bin", { serialId: "RECORDED-OLD-SHORTAGE" }),
          amount: stockAmount("1", "piece"),
        }),
    });
    expect(corrected.event.kind).toBe(InventoryEventKind.Correction);
    const serialRows = await strict.read.positions({ itemId: "item-a" });
    expect(serialRows).toHaveLength(1);
    expect(serialRows[0]?.key.placementNodeId).toBe("adjacent-bin");
    expect(serialRows[0]?.measurements.primary.quantity.amountMinor).toBe(1);
  });

  it("rejects a negative serialized historical assertion even under Record policy", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    const plan = await inventory.stock.planHistorical({
      operationId: "historical-serialized-deficit",
      occurredAtEpochMs: time2,
      reason: "A serialized unit was reportedly issued before any accountable receipt.",
      assertions: [
        {
          assertionId: "unsupported-serial-issue",
          assert: (plans) =>
            plans.issue({
              occurredAtEpochMs: time1,
              from: loosePosition("store", { serialId: "SERIAL-MISSING" }),
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(plan).toMatchObject({
      valid: false,
      conflict: { code: "serialized-deficit" },
    });
  });

  it("can append-only omit earlier historical assertions without changing ordinary APIs", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "historical-omit-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    const first = await inventory.stock.recordHistorical({
      operationId: "historical-omit-first",
      occurredAtEpochMs: time3,
      reason: "A one-piece temporary loss was initially asserted.",
      assertions: [
        {
          assertionId: "temporary-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "temporary-found",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time2,
              from: plans.outputOf("temporary-missing"),
              into: "store",
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(first.event.historicalRepair?.assertions).toHaveLength(2);

    const second = await inventory.stock.recordHistorical({
      operationId: "historical-omit-second",
      occurredAtEpochMs: time3,
      reason: "Audit showed the temporary loss report belonged to another item.",
      assertions: [],
      omittedAssertionIds: ["temporary-missing", "temporary-found"],
    });
    expect(second.event.historicalRepair?.omittedAssertionIds).toEqual([
      "temporary-found",
      "temporary-missing",
    ]);
    expect(
      (await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(3);
    expect(await inventory.read.whereabouts()).toEqual([]);
  });

  it("does not add empty historical fields to ordinary event shapes", async () => {
    const inventory = createTestInventory();
    const receipt = await inventory.stock.receive({
      operationId: "ordinary-shape-receipt",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });

    expect(Object.hasOwn(receipt.event, "historicalRepair")).toBe(false);
    expect(Object.hasOwn(receipt.event, "historicalImpact")).toBe(false);
    expect(Object.hasOwn(receipt.event, "correctionReplacement")).toBe(false);
  });

  it("does not flatten replacement callback failures into domain conflicts", async () => {
    const inventory = createTestInventory();
    const receipt = await inventory.stock.receive({
      operationId: "callback-failure-root",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    const before = await inventory.read.world();

    await expect(
      inventory.stock.planCorrection({
        operationId: "callback-failure-plan",
        occurredAtEpochMs: time1,
        correctsEventId: receipt.event.eventId,
        reason: "Exercise caller failure propagation.",
        replaceWith: () => {
          throw new TypeError("application replacement callback failed");
        },
      })
    ).rejects.toThrow("application replacement callback failed");
    expect((await inventory.read.world()).revision).toBe(before.revision);
  });

  it("lets a late historical receipt clear a current recorded deficit without inventing a count", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "late-source-issue",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("5", "piece"),
    });
    const repair = {
      operationId: "late-source-repair",
      occurredAtEpochMs: time3,
      reason: "The five-piece source receipt was entered late.",
      assertions: [
        {
          assertionId: "late-source-receipt",
          assert: (plans: Parameters<
            typeof inventory.stock.planHistorical
          >[0]["assertions"][number]["assert"] extends (
            plans: infer Plans
          ) => unknown
            ? Plans
            : never) =>
            plans.receive({
              occurredAtEpochMs: time0,
              to: loosePosition("store"),
              amount: stockAmount("5", "piece"),
            }),
        },
      ],
    };
    const plan = await inventory.stock.planHistorical(repair);
    expect(plan.valid).toBe(true);
    if (!plan.valid) throw new Error(plan.conflict.message);
    expect(plan.impact.deficits).toEqual([]);

    await inventory.stock.recordHistorical(repair);
    const availability = await inventory.read.availability({
      itemId: "item-a",
      placementNodeIds: ["store"],
    });
    expect(availability.revisions[0]?.onHand.primary.quantity.amountMinor).toBe(0);
    expect(availability.revisions[0]?.deficit.primary.quantity.amountMinor).toBe(0);
    expect(
      (await inventory.read.events({ kinds: [InventoryEventKind.CountAdjustment] }))
        .events
    ).toEqual([]);
  });


  it("reports a hard identity conflict when a serial was historically missing before an unrepaired transfer", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "serial-gap-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a", { serialId: "SERIAL-GAP" }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.transfer({
      operationId: "serial-gap-transfer",
      occurredAtEpochMs: time2,
      from: loosePosition("a", { serialId: "SERIAL-GAP" }),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    });

    const plan = await inventory.stock.planHistorical({
      operationId: "serial-gap-repair",
      occurredAtEpochMs: time3,
      reason: "The serialized unit was reported missing before its transfer.",
      assertions: [
        {
          assertionId: "serial-gap-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("a", { serialId: "SERIAL-GAP" }),
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });

    expect(plan.valid).toBe(false);
    if (plan.valid) throw new Error("Missing serial history must conflict.");
    expect(["negative-stock", "serialized-deficit"]).toContain(plan.conflict.code);
    expect(
      (await inventory.read.positions({ itemId: "item-a", serialIds: ["SERIAL-GAP"] }))[0]
        ?.key.placementNodeId
    ).toBe("b");
  });

  /** Derived embodied retirement is stock lifecycle, not an asserted metadata edit. */
  it("permits a late embodied scrap to retire its node without editing metadata", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "late-embodied-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "late-embodied-individualize",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      serialId: "LATE-CAB",
      asPlacementNode: { category: "cabinet" },
    });
    const before = await inventory.read.world();
    const metadataBefore = before.projection.placementNodes["LATE-CAB"];
    expect(metadataBefore?.retiredByEventId).toBeUndefined();

    const input = {
      operationId: "late-embodied-scrap-repair",
      occurredAtEpochMs: time3,
      reason: "The individualized cabinet was scrapped earlier.",
      assertions: [{
        assertionId: "late-embodied-scrap",
        assert: (plans: Parameters<
          typeof inventory.stock.recordHistorical
        >[0]["assertions"][number]["assert"] extends (plans: infer Plans) => unknown
          ? Plans
          : never) => plans.scrap({
            occurredAtEpochMs: time2,
            from: loosePosition("store", { serialId: "LATE-CAB" }),
            amount: stockAmount("1", "piece"),
            reason: "Physical retirement verified after the fact.",
          }),
      }],
    };

    const planned = await inventory.stock.planHistorical(input);
    if (!planned.valid) throw new Error(planned.conflict.message);
    expect(planned.valid).toBe(true);
    expect(planned.event.lotDefinitions).toEqual([]);
    expect(planned.event.placementNodeDefinitions).toEqual([]);
    expect((await inventory.read.world()).revision).toBe(before.revision);

    const committed = await inventory.stock.recordHistorical(input);
    const retired = await inventory.read.placementNode("LATE-CAB");
    expect(retired?.definition).toEqual(metadataBefore?.definition);
    expect(retired?.rootEventId).toBe(metadataBefore?.rootEventId);
    expect(retired?.retiredByEventId).toBeDefined();
    expect(await inventory.read.positions({
      itemId: "item-a",
      serialIds: ["LATE-CAB"],
    })).toEqual([]);
    await expect(inventory.stock.receive({
      operationId: "reject-ordinary-revival-of-late-cab",
      occurredAtEpochMs: time3,
      to: loosePosition("store", { serialId: "LATE-CAB" }),
      amount: stockAmount("1", "piece"),
    })).rejects.toThrow();
    expect((await inventory.stock.recordHistorical(input)).replayed).toBe(true);
    const world = await inventory.read.world();
    const rebuilt = projectInventoryEvents({
      catalog: createTabletCatalog(),
      events: Object.values(world.projection.events),
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(rebuilt.placementNodes["LATE-CAB"]?.retiredByEventId).toBe(
      retired?.retiredByEventId
    );
    expect(committed.event.kind).toBe(InventoryEventKind.HistoricalRepair);

    // Correcting the asserted history can restore the same immutable master.
    await inventory.stock.recordHistorical({
      operationId: "late-embodied-scrap-omission",
      occurredAtEpochMs: time3,
      reason: "A later inspection confirmed this cabinet had not been scrapped.",
      assertions: [],
      omittedAssertionIds: ["late-embodied-scrap"],
    });
    const revived = await inventory.read.placementNode("LATE-CAB");
    expect(revived?.definition).toEqual(metadataBefore?.definition);
    expect(revived?.rootEventId).toBe(metadataBefore?.rootEventId);
    expect(revived?.retiredByEventId).toBeUndefined();
    expect(await inventory.read.positions({
      itemId: "item-a",
      serialIds: ["LATE-CAB"],
    })).toHaveLength(1);
    const restoredWorld = await inventory.read.world();
    expect(projectInventoryEvents({
      catalog: createTabletCatalog(),
      events: Object.values(restoredWorld.projection.events),
      deficitPolicy: InventoryDeficitPolicy.Reject,
    })).toEqual(restoredWorld.projection);
  });

  it.each([false, true])("restores an embodied serial after a zero-net historical scrap replacement (canonical=%s)",
    /** Omitting an active replacement must follow the effective historical retirement without changing metadata masters. */
    async (canonical) => {
      let interrupted = false;
      const backing = createInMemoryInventoryDurableStorage({
        /** Freeze the eligible zero-net replacement after its native plan has actually been retained. */
        failpoint: ({ operationId, stage, timing }) => {
          if (!canonical && operationId === "replacement-cab-second" && stage === InventoryStorageWriteStage.Begin &&
              timing === "after" && !interrupted) {
            interrupted = true;
            throw new Error("Interrupted staged historical replacement.");
          }
        },
      });
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage);
      await inventory.stock.receive({
        /** Fund the ordinary serialized-container workflow before any historical changes. */
        operationId: "replacement-cab-receive", occurredAtEpochMs: time0,
        to: loosePosition("store"), amount: stockAmount("1", "piece"),
      });
      await inventory.stock.individualize({
        /** Public individualization establishes both the real serial and immutable container metadata. */
        operationId: "replacement-cab-individualize", occurredAtEpochMs: time1,
        from: loosePosition("store"), amount: stockAmount("1", "piece"),
        serialId: "REPLACEMENT-CAB", asPlacementNode: { category: "cabinet" },
      });
      const selector = { itemId: "item-a", serialIds: ["REPLACEMENT-CAB"] };
      const originalRows = await inventory.read.positions(selector);
      const originalNode = await inventory.read.placementNode("REPLACEMENT-CAB");
      const originalAncestry = await inventory.read.placementAncestry("REPLACEMENT-CAB");
      const first = await inventory.stock.recordHistorical({
        /** The first retained assertion establishes a genuine retirement at its historical cut. */
        operationId: "replacement-cab-first", occurredAtEpochMs: time3,
        reason: "The cabinet was believed to have been scrapped.",
        assertions: [{
          /** This exact source assertion can later be replaced through supported omission. */
          assertionId: "replacement-cab-scrap-a",
          assert: (plans) => plans.scrap({
            occurredAtEpochMs: time2, from: loosePosition("store", { serialId: "REPLACEMENT-CAB" }),
            amount: stockAmount("1", "piece"), reason: "First recorded retirement time.",
          }),
        }],
      });
      expect((await inventory.read.placementNode("REPLACEMENT-CAB"))?.retiredByEventId).toBe(first.event.eventId);
      /** Retain the published pre-replacement world to check the metadata owner's copy-on-write boundary. */
      const beforeReplacement = await backing.readWorld();
      const replacementInput: InventoryOnceHistoricalRepairInput = {
        /** Replace the original historical fact without changing today's absent serial stock. */
        operationId: "replacement-cab-second", occurredAtEpochMs: time3,
        reason: "Correct the historical retirement time.",
        omittedAssertionIds: ["replacement-cab-scrap-a"],
        assertions: [{
          /** The active replacement has its own identity and genuine later historical cut. */
          assertionId: "replacement-cab-scrap-b",
          assert: (plans) => plans.scrap({
            occurredAtEpochMs: time2 + 1, from: loosePosition("store", { serialId: "REPLACEMENT-CAB" }),
            amount: stockAmount("1", "piece"), reason: "Corrected retirement time.",
          }),
        }],
      };
      /** Both adapters retain the same supported replacement; only the native case interrupts its staged publication. */
      let replacement: Awaited<ReturnType<typeof inventory.stock.recordHistorical>>;
      if (canonical) {
        replacement = await inventory.stock.recordHistorical(replacementInput);
      } else {
        await expect(inventory.stock.recordHistorical(replacementInput)).rejects.toThrow("Interrupted staged historical replacement.");
        expect(interrupted).toBe(true);
        const readOperation = storage.readOperation.bind(storage);
        const applying = await readOperation(replacementInput.operationId);
        expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
        expect(applying?.segmentedPlan).toBeDefined();
        expect(applying?.plan).toBeUndefined();
        const frozen = applying?.segmentedPlan?.event;
        expect(frozen?.historicalRepair?.omittedAssertionIds).toEqual(["replacement-cab-scrap-a"]);
        expect(frozen?.stockEffects).toEqual([]);
        const interruptedHead = backing.readSegmentedStockHead();
        let planOnlyReads = 0;
        /** A conforming adapter retains the native plan without duplicating its event on the Applying row. */
        const planOnly = vi.spyOn(storage, "readOperation").mockImplementation(async (operationId) => {
          const operation = await readOperation(operationId);
          if (operationId !== replacementInput.operationId || operation?.state !== InventoryDurableOperationState.Applying) return operation;
          planOnlyReads += 1;
          const { event: _duplicatedEvent, ...retainedPlan } = operation;
          return retainedPlan;
        });
        const worldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Retained native history retry loaded the world."));
        try {
          replacement = await inventory.stock.recordHistorical(replacementInput);
          expect(planOnlyReads).toBeGreaterThan(0);
          expect(replacement).toEqual({ receipt: applying?.receipt, event: frozen, replayed: true });
          const completed = await readOperation(replacementInput.operationId);
          expect(completed).toMatchObject({
            state: InventoryDurableOperationState.Completed, receipt: applying?.receipt, event: frozen,
          });
          const publishedHead = backing.readSegmentedStockHead();
          expect(publishedHead).toEqual({
            ...interruptedHead, worldRevision: interruptedHead.worldRevision + 1,
            recordSequence: interruptedHead.recordSequence + 1,
          });
          expect(await inventory.stock.recordHistorical(replacementInput)).toEqual(replacement);
          expect(backing.readSegmentedStockHead()).toEqual(publishedHead);
          expect(await readOperation(replacementInput.operationId)).toEqual(completed);
          expect(worldRead).not.toHaveBeenCalled();
        } finally {
          planOnly.mockRestore();
          worldRead.mockRestore();
        }
      }
      /** Observe native metadata before a later world read could replay and conceal a stale publication. */
      expect(backing.readSegmentedPlacementNode("REPLACEMENT-CAB")).toEqual({
        /** Only the effective retiring envelope changes; the original metadata assertion is retained. */
        ...originalNode, retiredByEventId: replacement.event.eventId,
      });
      expect(beforeReplacement.projection.placementNodes["REPLACEMENT-CAB"]?.retiredByEventId).toBe(first.event.eventId);
      expect(replacement.event.historicalRepair?.embodimentRetirements).toEqual([{
        assertionId: "replacement-cab-scrap-b", itemId: "item-a", serialId: "REPLACEMENT-CAB",
      }]);
      expect(replacement.event.stockEffects).toEqual([]);
      expect(await inventory.read.positions(selector)).toEqual([]);
      expect((await inventory.read.placementNode("REPLACEMENT-CAB"))?.definition).toEqual(originalNode?.definition);
      const beforeRestore = backing.readSegmentedStockHead();
      await expect(inventory.stock.receive({
        /** A fresh ordinary receipt remains unable to revive this retired container. */
        operationId: "replacement-cab-invalid-revival", occurredAtEpochMs: time3,
        to: loosePosition("store", { serialId: "REPLACEMENT-CAB" }), amount: stockAmount("1", "piece"),
      })).rejects.toThrow("cannot become current stock again");
      expect(backing.readSegmentedStockHead()).toEqual(beforeRestore);
      expect(await backing.readOperation("replacement-cab-invalid-revival")).toBeUndefined();
      const restore: InventoryOnceHistoricalRepairInput = {
        /** Omit only the currently active replacement, preserving the original immutable metadata. */
        operationId: "replacement-cab-restore", occurredAtEpochMs: time3,
        reason: "Inspection confirmed that the cabinet was not scrapped.",
        assertions: [], omittedAssertionIds: ["replacement-cab-scrap-b"],
      };
      const planned = await inventory.stock.planHistorical(restore);
      if (!planned.valid) throw new Error(planned.conflict.message);
      expect(planned.event.placementNodeDefinitions).toEqual([]);
      expect(backing.readSegmentedStockHead()).toEqual(beforeRestore);
      const restored = await inventory.stock.recordHistorical(restore);
      expect(await inventory.read.positions(selector)).toEqual(originalRows);
      expect(await inventory.read.placementNode("REPLACEMENT-CAB")).toEqual({
        /** Effective omission revives the same root and definition; only the current assertion changes. */
        ...originalNode, assertedByEventId: restored.event.eventId,
      });
      expect(await inventory.read.placementAncestry("REPLACEMENT-CAB")).toEqual(originalAncestry);
      const completed = backing.readSegmentedStockHead();
      expect(completed).toEqual({
        ...beforeRestore, worldRevision: beforeRestore.worldRevision + 1, recordSequence: beforeRestore.recordSequence + 1,
      });
      expect(await backing.readOperation(restore.operationId)).toMatchObject({
        /** Successful restoration retains one completed operation for exact retries. */
        state: InventoryDurableOperationState.Completed, event: restored.event,
      });
      expect(await inventory.stock.recordHistorical(restore)).toEqual({ ...restored, replayed: true });
      expect(backing.readSegmentedStockHead()).toEqual(completed);
      const world = await inventory.read.world();
      expect(projectInventoryEvents({
        /** Independent full replay must retain the same effective lifetime and immutable metadata. */
        catalog: createTabletCatalog(), events: Object.values(world.projection.events), deficitPolicy: InventoryDeficitPolicy.Reject,
      })).toEqual(world.projection);
    });


  it.each([false, true])("keeps retirement ownership when replacing only historical serial moves (canonical=%s)",
    /** Movement replacement must not appropriate the separate assertion that depleted the serial. */
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      await inventory.stock.receive({
        /** Fund a genuine embodied serial through the ordinary public workflow. */
        operationId: "move-retirement-receive", occurredAtEpochMs: time0,
        to: loosePosition("store"), amount: stockAmount("1", "piece"),
      });
      await inventory.stock.individualize({
        /** Keep the original serial and immutable placement metadata through every repair. */
        operationId: "move-retirement-individualize", occurredAtEpochMs: time1,
        from: loosePosition("store"), amount: stockAmount("1", "piece"),
        serialId: "MOVE-RETIRED-CAB", asPlacementNode: { category: "cabinet" },
      });
      const selector = { itemId: "item-a", serialIds: ["MOVE-RETIRED-CAB"] };
      const originalRows = await inventory.read.positions(selector);
      const originalNode = await inventory.read.placementNode("MOVE-RETIRED-CAB");
      const originalAncestry = await inventory.read.placementAncestry("MOVE-RETIRED-CAB");
      const first = await inventory.stock.recordHistorical({
        /** Conserved movements precede the genuinely depleting assertion in one envelope. */
        operationId: "move-retirement-first", occurredAtEpochMs: time3,
        reason: "Record the cabinet movements and later retirement.",
        assertions: [{
          /** The outward movement preserves the same physical resource. */
          assertionId: "move-retirement-out-a",
          assert: (plans) => plans.transfer({
            occurredAtEpochMs: time2,
            from: loosePosition("store", { serialId: "MOVE-RETIRED-CAB" }),
            toPlacementNodeId: "other-store", amount: stockAmount("1", "piece"),
          }),
        }, {
          /** The return restores the original position before retirement. */
          assertionId: "move-retirement-back-a",
          assert: (plans) => plans.transfer({
            occurredAtEpochMs: time2 + 1,
            from: loosePosition("other-store", { serialId: "MOVE-RETIRED-CAB" }),
            toPlacementNodeId: "store", amount: stockAmount("1", "piece"),
          }),
        }, {
          /** Only this assertion owns the disappearance of the serial. */
          assertionId: "move-retirement-scrap",
          assert: (plans) => plans.scrap({
            occurredAtEpochMs: time2 + 2,
            from: loosePosition("store", { serialId: "MOVE-RETIRED-CAB" }),
            amount: stockAmount("1", "piece"), reason: "Retire the cabinet.",
          }),
        }],
      });
      expect(backing.readSegmentedPlacementNode("MOVE-RETIRED-CAB")).toEqual({
        ...originalNode, retiredByEventId: first.event.eventId,
      });
      const replacement = await inventory.stock.recordHistorical({
        /** Replace only conserved movements, keeping the genuine retirement unchanged. */
        operationId: "move-retirement-replacement", occurredAtEpochMs: time3,
        reason: "Correct movement evidence without changing retirement.",
        omittedAssertionIds: ["move-retirement-out-a", "move-retirement-back-a"],
        assertions: [{
          /** Fresh assertion identity still preserves the serial through a debit and credit. */
          assertionId: "move-retirement-out-b",
          assert: (plans) => plans.transfer({
            occurredAtEpochMs: time2,
            from: loosePosition("store", { serialId: "MOVE-RETIRED-CAB" }),
            toPlacementNodeId: "other-store", amount: stockAmount("1", "piece"),
          }),
        }, {
          /** The replacement return preserves the same final position. */
          assertionId: "move-retirement-back-b",
          assert: (plans) => plans.transfer({
            occurredAtEpochMs: time2 + 1,
            from: loosePosition("other-store", { serialId: "MOVE-RETIRED-CAB" }),
            toPlacementNodeId: "store", amount: stockAmount("1", "piece"),
          }),
        }],
      });
      expect(first.event.historicalRepair?.embodimentRetirements).toEqual([{
        assertionId: "move-retirement-scrap", itemId: "item-a", serialId: "MOVE-RETIRED-CAB",
      }]);
      expect(replacement.event.historicalRepair?.embodimentRetirements).toBeUndefined();
      expect(replacement.event.stockEffects).toEqual([]);
      /** Read the actual index before a world materialization can reconstruct metadata. */
      expect(backing.readSegmentedPlacementNode("MOVE-RETIRED-CAB")).toEqual({
        ...originalNode, retiredByEventId: first.event.eventId,
      });
      expect(await inventory.read.positions(selector)).toEqual([]);
      const beforeRestore = backing.readSegmentedStockHead();
      const restore: InventoryOnceHistoricalRepairInput = {
        /** Omit the unchanged genuine retirement and restore the original serial. */
        operationId: "move-retirement-restore", occurredAtEpochMs: time3,
        reason: "Correct the retirement report.",
        assertions: [], omittedAssertionIds: ["move-retirement-scrap"],
      };
      const restored = await inventory.stock.recordHistorical(restore);
      expect(backing.readSegmentedPlacementNode("MOVE-RETIRED-CAB")).toEqual({
        ...originalNode, assertedByEventId: restored.event.eventId,
      });
      expect(await inventory.read.positions(selector)).toEqual(originalRows);
      expect(await inventory.read.placementAncestry("MOVE-RETIRED-CAB")).toEqual(originalAncestry);
      const completed = backing.readSegmentedStockHead();
      expect(completed).toEqual({
        ...beforeRestore, worldRevision: beforeRestore.worldRevision + 1, recordSequence: beforeRestore.recordSequence + 1,
      });
      expect(await inventory.stock.recordHistorical(restore)).toEqual({ ...restored, replayed: true });
      expect(backing.readSegmentedStockHead()).toEqual(completed);
      const world = await inventory.read.world();
      expect(projectInventoryEvents({
        /** Independent replay must retain the same lifetime and complete physical partition. */
        catalog: createTabletCatalog(), events: Object.values(world.projection.events), deficitPolicy: InventoryDeficitPolicy.Reject,
      })).toEqual(world.projection);
    });

  it("fails closed when v1 historical repair would introduce metadata masters", async () => {
    const inventory = createTestInventory();
    const plan = await inventory.stock.planHistorical({
      operationId: "metadata-boundary-repair",
      occurredAtEpochMs: time3,
      reason: "Exercise the v1 metadata boundary.",
      assertions: [
        {
          assertionId: "metadata-boundary-receipt",
          assert: (plans) =>
            plans.receive({
              occurredAtEpochMs: time1,
              to: loosePosition("store", { lotId: "NEW-HISTORICAL-LOT" }),
              amount: stockAmount("1", "piece"),
              lot: { expiresAtEpochMs: time3 + 10_000 },
            }),
        },
      ],
    });

    expect(plan.valid).toBe(false);
    if (plan.valid) throw new Error("Metadata-changing repair must fail closed.");
    expect(plan.conflict.code).toBe("invalid-history");
    expect(plan.conflict.message).toContain(
      "cannot create/change lot or placement-node metadata"
    );
  });

  it("records one late scrap idempotently through ordinary scrap semantics", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "late-scrap-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    const input = {
      operationId: "late-scrap-repair",
      occurredAtEpochMs: time3,
      reason: "Audit showed one piece was discarded earlier.",
      assertions: [
        {
          assertionId: "late-scrap-assertion",
          assert: (plans: Parameters<
            typeof inventory.stock.recordHistorical
          >[0]["assertions"][number]["assert"] extends (
            plans: infer Plans
          ) => unknown
            ? Plans
            : never) =>
            plans.scrap({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
              reason: "Discarded from the shaky cart.",
            }),
        },
      ],
    };

    const first = await inventory.stock.recordHistorical(input);
    expect(first.event.historicalRepair?.assertions[0]?.event.kind).toBe(
      InventoryEventKind.Scrap
    );
    expect(
      (await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(2);
    const replay = await inventory.stock.recordHistorical(input);
    expect(replay.replayed).toBe(true);
    expect(replay.event).toEqual(first.event);
    await expect(
      inventory.stock.recordHistorical({
        ...input,
        reason: "Changed historical scrap intent.",
      })
    ).rejects.toThrow("changed intent");
  });


  it("uses an explicit same-time anchor and rejects a missing anchor", async () => {
    const inventory = createTestInventory();
    const received = await inventory.stock.receive({
      operationId: "anchor-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a", { serialId: "SERIAL-ANCHOR" }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.transfer({
      operationId: "anchor-transfer",
      occurredAtEpochMs: time1,
      from: loosePosition("a", { serialId: "SERIAL-ANCHOR" }),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    });

    const anchored = await inventory.stock.planHistorical({
      operationId: "anchor-repair",
      occurredAtEpochMs: time3,
      reason: "Force the assertion between receive and transfer.",
      assertions: [
        {
          assertionId: "anchor-missing",
          afterEventId: received.event.eventId,
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("a", { serialId: "SERIAL-ANCHOR" }),
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(anchored.valid).toBe(false);

    const missingAnchor = await inventory.stock.planHistorical({
      operationId: "missing-anchor-repair",
      occurredAtEpochMs: time3,
      reason: "Reject an unknown ordering anchor.",
      assertions: [
        {
          assertionId: "missing-anchor-assertion",
          afterEventId: "event-that-does-not-exist",
          assert: (plans) =>
            plans.receive({
              occurredAtEpochMs: time1,
              to: loosePosition("a"),
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(missingAnchor).toMatchObject({
      valid: false,
      conflict: { code: "missing-anchor" },
    });
  });

  it.each([
    { canonical: false, relayed: false }, { canonical: true, relayed: false },
    { canonical: false, relayed: true }, { canonical: true, relayed: true },
  ])("uses backdated receipts before an unanchored issue (canonical: $canonical, relayed: $relayed)", async ({ canonical, relayed }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createTestInventory(storage);
    const position = loosePosition("backdated-bin", { lotId: "BACKDATED" });
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "later-receipt", occurredAtEpochMs: time2, to: position, amount: one });
    const source = relayed ? loosePosition("backdated-source", { lotId: "BACKDATED" }) : position;
    if (relayed) {
      await inventory.stock.receive({ operationId: "later-source-receipt", occurredAtEpochMs: time2, to: source, amount: one });
      await inventory.stock.transfer({
        operationId: "backdated-transfer", occurredAtEpochMs: time0 + 1,
        from: source, toPlacementNodeId: "backdated-bin", amount: one,
      });
    }
    await inventory.stock.receive({ operationId: "earlier-receipt", occurredAtEpochMs: time0, to: source, amount: one });
    const repair: InventoryOnceHistoricalRepairInput = {
      operationId: "backdated-issue",
      occurredAtEpochMs: time3,
      reason: "The earlier receipt funded the missed issue.",
      assertions: [{
        assertionId: "missed-issue",
        /** Record a physical issue without imposing an explicit anchor. */
        assert: (plans) => plans.issue({ occurredAtEpochMs: time1, from: position, amount: one }),
      }],
    };
    const planned = await inventory.stock.planHistorical(repair);
    expect(planned.valid).toBe(true);
    const recorded = await inventory.stock.recordHistorical(repair);
    expect(recorded.event.historicalImpact?.deficits).toEqual([]);
    expect(await inventory.read.planAllocation({
      selector: { itemId: position.itemId, placementNodeIds: ["backdated-bin"] },
      amount: one, method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
    })).toMatchObject({ lines: [{ layerStartedAtEpochMs: time2 }] });
  });

  it("rejects generic correction of a historical repair envelope", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "repair-envelope-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const repair = await inventory.stock.recordHistorical({
      operationId: "repair-envelope",
      occurredAtEpochMs: time2,
      reason: "One piece was historically missing.",
      assertions: [
        {
          assertionId: "repair-envelope-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });

    await expect(
      inventory.stock.correct({
        operationId: "repair-envelope-generic-correction",
        occurredAtEpochMs: time3,
        correctsEventId: repair.event.eventId,
        reason: "Historical repair must be superseded through its own semantics.",
        replaceWith: (plans) => plans.omit(),
      })
    ).rejects.toThrow(/historical repair|HistoricalRepair|historical-repair/iu);
  });

  it("rejects duplicate assertion identities without writing", async () => {
    const inventory = createTestInventory();
    const before = await inventory.read.world();
    await expect(
      inventory.stock.planHistorical({
        operationId: "duplicate-assertion-repair",
        occurredAtEpochMs: time3,
        reason: "Duplicate assertion identities are ambiguous.",
        assertions: [
          {
            assertionId: "duplicate-id",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0,
                to: loosePosition("store"),
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "duplicate-id",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time1,
                to: loosePosition("store"),
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      })
    ).rejects.toThrow("repeats assertionId");
    expect((await inventory.read.world()).revision).toBe(before.revision);
  });


  it("preserves caller order for same-time assertions instead of sorting by assertionId", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "same-time-order-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });

    const plan = await inventory.stock.planHistorical({
      operationId: "same-time-order-repair",
      occurredAtEpochMs: time3,
      reason: "The item was reported missing and found during one audit interval.",
      assertions: [
        {
          assertionId: "z-missing-first",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "a-found-second",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time1,
              from: plans.outputOf("z-missing-first"),
              into: "store",
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });

    expect(plan.valid).toBe(true);
    if (!plan.valid) throw new Error(plan.conflict.message);
    expect(plan.impact.deficits).toEqual([]);
  });

  it("replaces one earlier repair assertion explicitly without retaining stale effects", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "repair-replace-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.recordHistorical({
      operationId: "repair-replace-first",
      occurredAtEpochMs: time3,
      reason: "Initial audit estimated two discarded pieces.",
      assertions: [
        {
          assertionId: "initial-two-piece-scrap",
          assert: (plans) =>
            plans.scrap({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("2", "piece"),
              reason: "Initial historical write-off.",
            }),
        },
      ],
    });
    expect(
      (await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(3);

    await inventory.stock.recordHistorical({
      operationId: "repair-replace-second",
      occurredAtEpochMs: time3,
      reason: "Later evidence showed only one piece was discarded.",
      omittedAssertionIds: ["initial-two-piece-scrap"],
      assertions: [
        {
          assertionId: "final-one-piece-scrap",
          assert: (plans) =>
            plans.scrap({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
              reason: "Final historical write-off.",
            }),
        },
      ],
    });
    expect(
      (await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(4);
    await expect(
      inventory.stock.planHistorical({
        operationId: "repair-replace-third",
        occurredAtEpochMs: time3,
        reason: "The already removed assertion cannot be omitted twice.",
        omittedAssertionIds: ["initial-two-piece-scrap"],
        assertions: [],
      })
    ).resolves.toMatchObject({
      valid: false,
      conflict: { code: "invalid-history" },
    });
  });

  it.each([false, true])(
    "brings forward explicitly anchored dependents of a backdated predecessor ahead of an unanchored issue (sameTime: %s)",
    async (sameTime) => {
      const inventory = createTestInventory();
      const position = loosePosition("anchored-bin", { lotId: "ANCHORED" });
      const one = stockAmount("1", "piece");
      const two = stockAmount("2", "piece");
      const t100 = time0;
      const t110 = sameTime ? time0 : time0 + 10;
      const t150 = time1;
      const t200 = time2;

      await inventory.stock.receive({
        operationId: "later-receipt-t200",
        occurredAtEpochMs: t200,
        to: position,
        amount: one,
      });
      const backdated = await inventory.stock.receive({
        operationId: "backdated-receipt-t100",
        occurredAtEpochMs: t100,
        to: position,
        amount: one,
      });

      const repair: InventoryOnceHistoricalRepairInput = {
        operationId: `anchored-predecessor-repair-${String(sameTime)}`,
        occurredAtEpochMs: time3,
        reason: "Both early receipts funded the missed historical issue.",
        assertions: [
          {
            assertionId: "anchored-receipt-t110",
            afterEventId: backdated.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: t110,
                to: position,
                amount: one,
              }),
          },
          {
            assertionId: "unanchored-issue-t150",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: t150,
                from: position,
                amount: two,
              }),
          },
        ],
      };

      const planned = await inventory.stock.planHistorical(repair);
      expect(planned.valid).toBe(true);
      if (!planned.valid) throw new Error(planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);

      const recorded = await inventory.stock.recordHistorical(repair);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      const positions = await inventory.read.positions({
        itemId: position.itemId,
        placementNodeIds: ["anchored-bin"],
      });
      expect(positions[0]?.measurements.primary.quantity).toEqual(
        parseQuantity("1", "piece")
      );
      expect(
        await inventory.read.planAllocation({
          selector: { itemId: position.itemId, placementNodeIds: ["anchored-bin"] },
          amount: one,
          method: InventoryAllocationMethod.Fifo,
          atEpochMs: time3,
        })
      ).toMatchObject({ lines: [{ layerStartedAtEpochMs: t200 }] });
    }
  );

  it("does not let an anchored assertion seed predecessor closure without its anchor or move unrelated anchored assertions", () => {
    const catalog = createTabletCatalog();
    const binA = loosePosition("bin-a");
    const binB = loosePosition("bin-b");
    const binC = loosePosition("bin-c");
    const one = stockAmount("1", "piece");

    const seedA = commitInventoryEvent(
      createInventoryReceiptEvent({
        catalog,
        operationId: "seed-a-t200",
        occurredAtEpochMs: time2,
        to: binA,
        amount: one,
      }),
      time2,
      1
    );
    const seedB200 = commitInventoryEvent(
      createInventoryReceiptEvent({
        catalog,
        operationId: "seed-b-t200",
        occurredAtEpochMs: time2,
        to: binB,
        amount: one,
      }),
      time2,
      2
    );
    const anchorB = commitInventoryEvent(
      createInventoryReceiptEvent({
        catalog,
        operationId: "seed-b-t100",
        occurredAtEpochMs: time0,
        to: binB,
        amount: one,
      }),
      time2,
      3
    );
    const anchoredReceiptA = createInventoryReceiptEvent({
      catalog,
      operationId: "anchored-receipt-a",
      occurredAtEpochMs: time0 + 10,
      to: binA,
      amount: one,
    });
    const anchoredReceiptC = createInventoryReceiptEvent({
      catalog,
      operationId: "anchored-receipt-c",
      occurredAtEpochMs: time0 + 10,
      to: binC,
      amount: one,
    });
    const preRepairProjection = projectInventoryEvents({
      catalog,
      events: [seedA, seedB200, anchorB],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    const repairEvent = commitInventoryEvent(
      createInventoryHistoricalRepairEvent(
        {
          catalog,
          projection: preRepairProjection,
          historyEvents: undefined,
          operationId: "anchored-a-on-b",
          occurredAtEpochMs: time3,
          recordedAtEpochMs: time3,
          reason: "Record anchored receipts before later audit.",
          assertions: [
            {
              assertionId: "anchored-receipt-a",
              afterEventId: anchorB.eventId,
              event: anchoredReceiptA,
            },
            {
              assertionId: "anchored-receipt-c",
              afterEventId: anchorB.eventId,
              event: anchoredReceiptC,
            },
          ],
        },
        InventoryDeficitPolicy.Reject
      ).event,
      time3,
      4
    );
    const projection = projectInventoryEvents({
      catalog,
      events: [seedA, seedB200, anchorB, repairEvent],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });

    // The receipt already puts its eligible anchor before later stock to preserve its physical age.
    // Adding the issue must keep that prerequisite and leave unrelated entries in their existing order.
    const beforeIssue = replayInventoryHistoricalScenario({
      catalog, projection, deficitPolicy: InventoryDeficitPolicy.Reject, assertions: [],
    });
    const binAReplay = replayInventoryHistoricalScenario({
      catalog,
      projection,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      assertions: [
        {
          assertion: {
            assertionId: "unanchored-issue-bin-a",
            event: createInventoryIssueEvent({
              catalog,
              operationId: "issue-bin-a-t150",
              occurredAtEpochMs: time1,
              from: binA,
              amount: one,
            }),
          },
          recordedAtEpochMs: time3,
          durableOrder: projection.lastRecordSequence + 1,
          assertionOrder: 0,
        },
      ],
    });
    expect(binAReplay.impact.deficits).toEqual([]);
    const binASequenceByOp = new Map(
      binAReplay.effectiveEvents.map((event) => [event.operationId, event.recordSequence])
    );
    const binASequenceById = new Map(
      binAReplay.effectiveEvents.map((event) => [event.eventId, event.recordSequence])
    );
    expect(requiredReplaySequence(binASequenceByOp, "seed-b-t100")).toBeLessThan(
      requiredReplaySequence(binASequenceById, anchoredReceiptA.eventId)
    );
    expect(requiredReplaySequence(binASequenceById, anchoredReceiptA.eventId)).toBeLessThan(
      requiredReplaySequence(binASequenceByOp, "issue-bin-a-t150")
    );
    expect(requiredReplaySequence(binASequenceByOp, "issue-bin-a-t150")).toBeLessThan(
      requiredReplaySequence(binASequenceByOp, "seed-a-t200")
    );
    /** Inspect only the unrelated entries whose relative order the new issue must preserve. */
    const unrelatedOrder = (events: typeof binAReplay.effectiveEvents) => {
      const ids: string[] = [];
      for (const { eventId } of events) {
        if (eventId === seedB200.eventId || eventId === anchoredReceiptC.eventId) ids.push(eventId);
      }
      return ids;
    };
    const baselineUnrelatedOrder = unrelatedOrder(beforeIssue.effectiveEvents);
    expect([...baselineUnrelatedOrder].sort()).toEqual([seedB200.eventId, anchoredReceiptC.eventId].sort());
    expect(unrelatedOrder(binAReplay.effectiveEvents)).toEqual(baselineUnrelatedOrder);

    // An anchored assertion whose anchor occurred AFTER time1 (time2) cannot move ahead of time1.
    const binD = loosePosition("bin-d");
    const seedD200 = commitInventoryEvent(
      createInventoryReceiptEvent({
        catalog,
        operationId: "seed-d-t200",
        occurredAtEpochMs: time2,
        to: binD,
        amount: one,
      }),
      time2,
      2
    );
    const seedB200Late = commitInventoryEvent(seedB200, time2, 3);
    const anchorBLate = commitInventoryEvent(anchorB, time2, 4);
    const lateProjection = projectInventoryEvents({
      catalog,
      events: [seedA, seedD200, seedB200Late, anchorBLate],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    const lateRepairEvent = commitInventoryEvent(
      createInventoryHistoricalRepairEvent(
        {
          catalog,
          projection: lateProjection,
          operationId: "anchored-a-on-late-b",
          occurredAtEpochMs: time3,
          recordedAtEpochMs: time3,
          reason: "Anchor after seed-b-t200 so pre-time2 replay cannot cross it.",
          assertions: [
            {
              assertionId: "anchored-receipt-d-late",
              afterEventId: seedB200Late.eventId,
              event: createInventoryReceiptEvent({
                catalog,
                operationId: "anchored-receipt-d",
                occurredAtEpochMs: time0 + 10,
                to: binD,
                amount: one,
              }),
            },
          ],
        },
        InventoryDeficitPolicy.Reject
      ).event,
      time3,
      5
    );
    expect(() =>
      replayInventoryHistoricalScenario({
        catalog,
        projection: projectInventoryEvents({
          catalog,
          events: [seedA, seedD200, seedB200Late, anchorBLate, lateRepairEvent],
          deficitPolicy: InventoryDeficitPolicy.Reject,
        }),
        deficitPolicy: InventoryDeficitPolicy.Reject,
        assertions: [
          {
            assertion: {
              assertionId: "unanchored-issue-bin-d",
              event: createInventoryIssueEvent({
                catalog,
                operationId: "issue-bin-d-t150",
                occurredAtEpochMs: time1,
                from: binD,
                amount: one,
              }),
            },
            recordedAtEpochMs: time3,
            durableOrder: 6,
            assertionOrder: 0,
          },
        ],
      })
    ).toThrow(/negative stock/iu);

    // Reaching the same anchor through bin-b also preserves the unrelated receipt's established order.
    const replay = replayInventoryHistoricalScenario({
      catalog,
      projection,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      assertions: [
        {
          assertion: {
            assertionId: "unanchored-issue-bin-b",
            event: createInventoryIssueEvent({
              catalog,
              operationId: "issue-bin-b-t150",
              occurredAtEpochMs: time1,
              from: binB,
              amount: one,
            }),
          },
          recordedAtEpochMs: time3,
          durableOrder: projection.lastRecordSequence + 1,
          assertionOrder: 0,
        },
      ],
    });
    expect(replay.impact.deficits).toEqual([]);
    const sequenceByOperationId = new Map(
      replay.effectiveEvents.map((event) => [event.operationId, event.recordSequence])
    );

    expect(requiredReplaySequence(sequenceByOperationId, "seed-b-t100")).toBeLessThan(
      requiredReplaySequence(sequenceByOperationId, "seed-b-t200")
    );
    expect(unrelatedOrder(replay.effectiveEvents)).toEqual(baselineUnrelatedOrder);
  });

  it("replays a stock correction before an unanchored serial transfer that uses its stock", async () => {
    const inventory = createTestInventory();
    const serialId = "corrected-source-serial";
    const source = loosePosition("B", { serialId });
    const destination = loosePosition("C", { serialId });
    const amount = stockAmount("1", "piece");
    const receipt = await inventory.stock.receive({
      operationId: "receive-serial-a", occurredAtEpochMs: time0,
      to: loosePosition("A", { serialId }), amount,
    });
    await inventory.stock.correct({
      operationId: "correct-serial-b", occurredAtEpochMs: time1, correctsEventId: receipt.event.eventId,
      reason: "The serial was originally received at B.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: source, amount }),
    });
    await inventory.stock.recordHistorical({
      operationId: "repair-serial-c", occurredAtEpochMs: time2, reason: "The serial moved to C.",
      assertions: [{
        assertionId: "move-serial",
        assert: (plans) => plans.transfer({ occurredAtEpochMs: time2, from: source, toPlacementNodeId: "C", amount }),
      }],
    });
    await inventory.counts.start({
      countId: "serial-count", operationId: "serial-count-start", startedAtEpochMs: time2,
      selector: { itemId: "item-a", placementNodeIds: ["C"] },
    });
    await inventory.counts.observe({
      countId: "serial-count", operationId: "serial-count-observe", observedAtEpochMs: time2,
      observations: [{
        position: { ...destination, itemRevisionId: "item-a-v2" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const result = await inventory.counts.reconcile({
      countId: "serial-count", operationId: "serial-count-reconcile", completedAtEpochMs: time3,
    });
    expect(result.event).toBeUndefined();
  });

  it.each(["A", "B"])("keeps the superseded correction to %s when moving placement predecessors", async (firstParent) => {
    const inventory = createTestInventory();
    const origin = await inventory.placement.move({
      operationId: "supersession-root", occurredAtEpochMs: time0 + 10, nodeId: "X", into: "A",
    });
    await inventory.stock.receive({
      operationId: "supersession-observed-stock", occurredAtEpochMs: time0 + 10,
      to: loosePosition("X"), amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "supersession-later-stock", occurredAtEpochMs: time0 + 40,
      to: loosePosition("X", { lotId: "late" }), amount: stockAmount("1", "piece"),
    });
    for (const [time, parent] of [[25, firstParent], [20, "C"]] as const) {
      await inventory.stock.correct({
        operationId: "supersession-correct-" + parent, occurredAtEpochMs: time0 + time,
        correctsEventId: origin.event.eventId, reason: "Correct the recorded parent.",
        replaceWith: (plans) => plans.placement({ occurredAtEpochMs: time0 + 10, nodeId: "X", toParentNodeId: parent }),
      });
    }
    await inventory.stock.recordHistorical({
      operationId: "supersession-repair", occurredAtEpochMs: time0 + 30, reason: "X moved under D.",
      assertions: [{
        assertionId: "move-x-to-d",
        assert: (plans) => plans.placement({ occurredAtEpochMs: time0 + 30, nodeId: "X", toParentNodeId: "D" }),
      }],
    });
    for (const parent of ["A", "B", "C"]) {
      const countId = "supersession-early-" + parent;
      await inventory.counts.start({ countId, operationId: countId + "-start", startedAtEpochMs: time0 + 15,
        selector: { itemId: "item-a", withinPlacementNodeIds: [parent] } });
      await inventory.counts.observe({ countId, operationId: countId + "-observe", observedAtEpochMs: time0 + 15,
        observations: parent === "C" ? [{
          position: { ...loosePosition("X"), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        }] : [] });
      expect((await inventory.counts.reconcile({ countId, operationId: countId + "-reconcile", completedAtEpochMs: time0 + 36 })).event).toBeUndefined();
    }
    await inventory.counts.start({
      countId: "supersession-count", operationId: "supersession-count-start", startedAtEpochMs: time0 + 35,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["D"] },
    });
    await inventory.counts.observe({
      countId: "supersession-count", operationId: "supersession-count-observe", observedAtEpochMs: time0 + 35,
      observations: [{
        position: { ...loosePosition("X"), itemRevisionId: "item-a-v2" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const result = await inventory.counts.reconcile({
      countId: "supersession-count", operationId: "supersession-count-reconcile", completedAtEpochMs: time0 + 36,
    });
    expect(result.event).toBeUndefined();
  });

  it.each([false, true])("keeps a placement correction ahead of a later count-cut repair (anchored=%s)", async (anchored) => {
    const inventory = createTestInventory();
    const initialMove = await inventory.placement.move({
      operationId: "correction-order-move-a",
      occurredAtEpochMs: time0 + 10,
      nodeId: "X",
      into: "A",
    });
    await inventory.stock.receive({
      operationId: "correction-order-stock",
      occurredAtEpochMs: time0 + 10,
      to: loosePosition("X"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.correct({
      operationId: "correction-order-correct-b",
      occurredAtEpochMs: time0 + 20,
      correctsEventId: initialMove.event.eventId,
      reason: "X was placed under B first.",
      replaceWith: (plans) =>
        plans.placement({
          occurredAtEpochMs: time0 + 20,
          nodeId: "X",
          toParentNodeId: "B",
        }),
    });
    await inventory.stock.recordHistorical({
      operationId: "correction-order-repair-c",
      occurredAtEpochMs: time0 + 25,
      reason: "X moved under C later.",
      assertions: [
        {
          assertionId: "move-x-c",
          ...(anchored ? { afterEventId: initialMove.event.eventId } : {}),
          assert: (plans) =>
            plans.placement({
              occurredAtEpochMs: time0 + 25,
              nodeId: "X",
              toParentNodeId: "C",
            }),
        },
      ],
    });
    expect(await inventory.read.placementAncestry("X")).toEqual(["X", "C"]);
    await inventory.counts.start({
      countId: "correction-order-count",
      operationId: "correction-order-count-start",
      startedAtEpochMs: time0 + 30,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["C"] },
    });
    await inventory.counts.observe({
      countId: "correction-order-count",
      operationId: "correction-order-count-observe",
      observedAtEpochMs: time0 + 30,
      observations: [
        {
          position: { ...loosePosition("X"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "correction-order-count",
      operationId: "correction-order-count-reconcile",
      completedAtEpochMs: time0 + 31,
    });
    expect(reconciled.event).toBeUndefined();
    expect(await inventory.read.placementAncestry("X")).toEqual(["X", "C"]);
  });

  it.each([false, true])(
    "loads and orders exact anchor prerequisites across retained and repaired effective events (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const binA = loosePosition("anchor-bin-a");
      const binB = loosePosition("anchor-bin-b");
      const one = stockAmount("1", "piece");
      const two = stockAmount("2", "piece");

      await inventory.stock.receive({
        operationId: "anchor-parity-seed-b",
        occurredAtEpochMs: time2,
        to: binB,
        amount: one,
      });
      const anchorB = await inventory.stock.receive({
        operationId: "anchor-parity-early-b",
        occurredAtEpochMs: time0,
        to: binB,
        amount: one,
      });
      const firstRepair = await inventory.stock.recordHistorical({
        operationId: "anchor-parity-repair-1",
        occurredAtEpochMs: time3,
        reason: "Anchor receipt on bin A directly onto earlier retained bin B event.",
        assertions: [
          {
            assertionId: "anchored-receipt-a1",
            afterEventId: anchorB.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 10,
                to: binA,
                amount: one,
              }),
          },
        ],
      });
      const effectiveA1Id = firstRepair.event.historicalRepair?.assertions[0]?.event.eventId;
      if (effectiveA1Id === undefined) {
        throw new Error("Expected effective eventId from first anchored repair.");
      }

      await inventory.stock.recordHistorical({
        operationId: "anchor-parity-repair-2",
        occurredAtEpochMs: time3,
        reason: "Chain second anchored receipt onto the effective event emitted by the first repair.",
        assertions: [
          {
            assertionId: "anchored-receipt-a2",
            afterEventId: effectiveA1Id,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 20,
                to: binA,
                amount: one,
              }),
          },
        ],
      });

      const issueBundle: InventoryOnceHistoricalRepairInput = {
        operationId: "anchor-parity-issue-a",
        occurredAtEpochMs: time3,
        reason: "Consume both earlier anchored receipts on bin A before later retained activity.",
        assertions: [
          {
            assertionId: "unanchored-issue-a",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time1,
                from: binA,
                amount: two,
              }),
          },
        ],
      };
      const planned = await inventory.stock.planHistorical(issueBundle);
      expect(planned.valid).toBe(true);
      if (!planned.valid) throw new Error(planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);

      const recorded = await inventory.stock.recordHistorical(issueBundle);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["anchor-bin-a"] })).toEqual([]);
      const remainingB = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["anchor-bin-b"] });
      expect(remainingB[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));

      const serialSource = loosePosition("serial-anchor-source", { serialId: "moved-serial" });
      const serialDestination = loosePosition("serial-anchor-destination", { serialId: "moved-serial" });
      await inventory.stock.receive({
        operationId: "serial-anchor-seed", occurredAtEpochMs: time0, to: serialSource, amount: one,
      });
      const serialMove = await inventory.stock.recordHistorical({
        operationId: "serial-anchor-move", occurredAtEpochMs: time3,
        reason: "The same serial left one position before arriving at another at the same time.",
        assertions: [
          { assertionId: "serial-leaves", assert: (plans) => plans.issue({
            occurredAtEpochMs: time0 + 20, from: serialSource, amount: one,
          }) },
          { assertionId: "serial-arrives", assert: (plans) => plans.receive({
            occurredAtEpochMs: time0 + 20, to: serialDestination, amount: one,
          }) },
        ],
      });
      const serialArrival = serialMove.event.historicalRepair?.assertions[1]?.event;
      if (serialArrival === undefined) throw new Error("Expected the retained serial arrival.");
      const dependent: InventoryOnceHistoricalRepairInput = {
        operationId: "serial-anchor-dependent", occurredAtEpochMs: time3,
        reason: "An earlier-authored disjoint fact waits for the serial's complete movement.",
        assertions: [{ assertionId: "serial-dependent", afterEventId: serialArrival.eventId,
          assert: (plans) => plans.receive({
            occurredAtEpochMs: time0 + 10, to: loosePosition("serial-anchor-dependent"), amount: one,
          }) }],
      };
      const beforeDependent = await backing.readWorld();
      const serialPlan = await inventory.stock.planHistorical(dependent);
      expect(await backing.readWorld()).toEqual(beforeDependent);
      expect(serialPlan.valid).toBe(true);
      if (!serialPlan.valid) throw new Error(serialPlan.conflict.message);
      expect(serialPlan.impact.deficits).toEqual([]);
      const serialRecorded = await inventory.stock.recordHistorical(dependent);
      expect(serialRecorded.event.historicalImpact?.deficits).toEqual([]);
      const serialRows = await inventory.read.positions({
        itemId: "item-a", placementNodeIds: ["serial-anchor-source", "serial-anchor-destination"],
      });
      expect(serialRows).toHaveLength(1);
      expect(serialRows[0]?.key).toEqual({ ...serialDestination, itemRevisionId: "item-a-v2" });
      expect(serialRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
      const afterDependent = await backing.readWorld();
      expect(await inventory.stock.recordHistorical(dependent)).toEqual({ ...serialRecorded, replayed: true });
      expect(await backing.readWorld()).toEqual(afterDependent);
    },
  );


  it.each([
    [false, false, InventoryDeficitPolicy.Reject], [true, false, InventoryDeficitPolicy.Reject],
    [false, true, InventoryDeficitPolicy.Reject], [true, true, InventoryDeficitPolicy.Reject],
    [false, false, InventoryDeficitPolicy.Record], [true, false, InventoryDeficitPolicy.Record],
    [false, true, InventoryDeficitPolicy.Record], [true, true, InventoryDeficitPolicy.Record],
  ] as const)("rechecks downstream issues when an anchor moves later (canonical=%s, early envelope=%s, policy=%s)", async (canonical, earlyEnvelope, policy) => {
    for (const consumption of ["ordinary", "unanchored", "anchored"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, policy);
      const one = stockAmount("1", "piece");
      const rootPosition = loosePosition("reverse-root");
      const root = await inventory.stock.receive({
        operationId: "reverse-root", occurredAtEpochMs: time0 + 10, to: rootPosition, amount: one,
      });
      let anchorId = root.event.eventId;
      const anchorIds = [anchorId];
      const length = earlyEnvelope ? 4 : 2;
      for (let index = 0; index < length; index += 1) {
        const assertionId = `reverse-link-${index}`;
        const assertions: InventoryOnceHistoricalRepairInput["assertions"][number][] = [{
          assertionId, afterEventId: anchorId,
          assert: (plans) => plans.receive({
            occurredAtEpochMs: time0 + 20 + index * 10, to: loosePosition(assertionId), amount: one,
          }),
        }];
        if (earlyEnvelope && index === 2) {
          // This envelope enters the root's stock query before the preceding anchor is reached.
          assertions.push({
            assertionId: "reverse-root-touch",
            assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 40, to: rootPosition, amount: one }),
          });
        }
        const linked = await inventory.stock.recordHistorical({
          operationId: assertionId, occurredAtEpochMs: time3, reason: "Retain the known receipt dependency.", assertions,
        });
        const effective = linked.event.historicalRepair?.assertions[0]?.event.eventId;
        if (effective === undefined) throw new Error("Expected the anchored receipt.");
        anchorId = effective;
        anchorIds.push(effective);
      }
      const from = loosePosition(`reverse-link-${length - 1}`);
      const issuedAt = time0 + 20 + length * 10;
      if (consumption === "ordinary") {
        await inventory.stock.issue({ operationId: "reverse-issue", occurredAtEpochMs: issuedAt, from, amount: one });
      } else {
        await inventory.stock.recordHistorical({
          operationId: "reverse-issue", occurredAtEpochMs: time3, reason: "Retain the known issue.",
          assertions: [{
            assertionId: "reverse-issue",
            ...(consumption === "anchored" ? { afterEventId: anchorId } : {}),
            assert: (plans) => plans.issue({ occurredAtEpochMs: issuedAt, from, amount: one }),
          }],
        });
      }
      const correction: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "reverse-retime", occurredAtEpochMs: time3, correctsEventId: root.event.eventId,
        reason: "The root receipt occurred after the issue.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: issuedAt + 10, to: rootPosition, amount: one }),
      };
      const before = await inventory.read.world();
      const revision = before.revision;
      const planned = await inventory.stock.planCorrection(correction);
      if (consumption !== "anchored" && policy === InventoryDeficitPolicy.Reject) {
        expect(planned.valid).toBe(false);
        await expect(inventory.stock.correct(correction)).rejects.toThrow("new negative stock interval");
        expect(await backing.readOperation(correction.operationId)).toBeUndefined();
        expect((await inventory.read.world()).revision).toBe(revision);
      } else {
        expect(planned.valid).toBe(true);
        const expected = consumption !== "anchored" ? [{
          position: from, startedAtEpochMs: issuedAt, endedAtEpochMs: issuedAt + 10,
          endedByEventId: anchorId,
          maximumDeficit: { primary: { quantity: parseQuantity("1", "piece") } },
        }] : [];
        expect(planned).toMatchObject({
          impact: { deficits: expected, affectedEventIds: expect.arrayContaining(anchorIds) },
        });
        const corrected = await inventory.stock.correct(correction);
        expect(corrected.event.historicalImpact?.deficits).toMatchObject(expected);
        expect(corrected.event.historicalImpact?.affectedEventIds).toEqual(expect.arrayContaining(anchorIds));
        expect(await inventory.stock.correct(correction)).toEqual({ ...corrected, replayed: true });
        const after = await inventory.read.world();
        for (const event of Object.values(before.projection.events)) {
          expect(after.projection.events[event.eventId]).toEqual(event);
        }
      }
    }
  });

  it.each([false, true])("keeps chronological prefixes exact without storing temporary positive totals (canonical=%s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "weight", revisionId: "weight-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { weight: item.revisionId } });
    for (const policy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, policy);
      const source = { itemId: item.itemId, placementNodeId: "store" };
      const amount = stockAmount("5.000000000000001", "kg");
      await inventory.stock.receive({ operationId: "first", occurredAtEpochMs: time0 + 10, to: source, amount });
      await inventory.stock.issue({ operationId: "issue", occurredAtEpochMs: time0 + 30, from: source, amount });
      const duplicate = await inventory.stock.receive({ operationId: "duplicate", occurredAtEpochMs: time0 + 20, to: source, amount });
      const input: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "omit-duplicate", occurredAtEpochMs: time2, correctsEventId: duplicate.event.eventId,
        reason: "The second receipt was duplicated.",
        replaceWith: (plans) => plans.omit(),
      };
      expect(await inventory.stock.planCorrection(input)).toMatchObject({ valid: true, impact: { deficits: [] } });
      const corrected = await inventory.stock.correct(input);
      expect(corrected.event.historicalImpact?.deficits).toEqual([]);
      expect(await inventory.read.positions({ itemId: item.itemId })).toEqual([]);
      expect(await inventory.stock.correct(input)).toEqual({ ...corrected, replayed: true });
      expect((await inventory.read.world()).projection.events[duplicate.event.eventId]).toEqual(duplicate.event);
    }
  });

  it.each([false, true])("compares retained negative prefixes without narrowing covered shortage (canonical=%s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "weight", revisionId: "weight-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { weight: item.revisionId } });
    for (const policy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, policy);
      const source = { itemId: item.itemId, placementNodeId: "store" };
      const amount = stockAmount("5.000000000000001", "kg");
      await inventory.stock.receive({ operationId: "first-receipt", occurredAtEpochMs: time0 + 30, to: source, amount });
      await inventory.stock.issue({ operationId: "first-issue", occurredAtEpochMs: time0 + 10, from: source, amount });
      await inventory.stock.receive({ operationId: "second-receipt", occurredAtEpochMs: time0 + 40, to: source, amount });
      const issued = await inventory.stock.issue({ operationId: "second-issue", occurredAtEpochMs: time0 + 20, from: source, amount });
      const input: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "delay-second-issue", occurredAtEpochMs: time2, correctsEventId: issued.event.eventId,
        reason: "The second issue followed the second receipt.",
        replaceWith: (plans) => plans.issue({ occurredAtEpochMs: time0 + 40, from: source, amount }),
      };
      const before = await backing.readWorld();
      expect(await inventory.stock.planCorrection(input)).toMatchObject({ valid: true, impact: { deficits: [] } });
      expect(await backing.readWorld()).toEqual(before);
      const corrected = await inventory.stock.correct(input);
      expect(corrected.event.historicalImpact?.deficits).toEqual([]);
      expect(await inventory.read.positions({ itemId: item.itemId })).toEqual([]);
      expect(await inventory.stock.correct(input)).toEqual({ ...corrected, replayed: true });
      expect((await backing.readWorld()).projection.events[issued.event.eventId]).toEqual(issued.event);
    }
  });

  it.each([false, true])("maps newly exposed wide shortage to the policy conflict (canonical=%s)", async (canonical) => {
    for (const deficitPolicy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
      const item = defineScalarInventoryItem({ itemId: "weight", revisionId: "weight-v1", axisId: "weight", unit: "kg" });
      const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { weight: item.revisionId } });
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, deficitPolicy);
      const source = { itemId: item.itemId, placementNodeId: "store" };
      const amount = stockAmount("5.000000000000001", "kg");
      await inventory.stock.receive({ operationId: "first-receipt", occurredAtEpochMs: time0 + 30, to: source, amount });
      await inventory.stock.issue({ operationId: "first-issue", occurredAtEpochMs: time0 + 10, from: source, amount });
      const receipt = await inventory.stock.receive({ operationId: "second-receipt", occurredAtEpochMs: time0 + 15, to: source, amount });
      await inventory.stock.issue({ operationId: "second-issue", occurredAtEpochMs: time0 + 20, from: source, amount });
      const input: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "delay-second-receipt", occurredAtEpochMs: time2, correctsEventId: receipt.event.eventId,
        reason: "The replenishment followed both issues.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 40, to: source, amount }),
      };
      const before = await backing.readWorld();
      const code = deficitPolicy === InventoryDeficitPolicy.Reject ? "negative-stock" : "invalid-history";
      expect(await inventory.stock.planCorrection(input)).toMatchObject({ valid: false, conflict: { code } });
      expect(await backing.readWorld()).toEqual(before);
      await expect(inventory.stock.correct(input)).rejects.toMatchObject({ conflict: { code } });
      expect(await backing.readWorld()).toEqual(before);
      expect(await backing.readOperation(input.operationId)).toBeUndefined();
      expect(await inventory.read.positions({ itemId: item.itemId })).toEqual([]);
    }
  });

  it.each([false, true])("orders an unanchored receipt before a later effective anchored issue in count replay (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const one = stockAmount("1", "piece"), anchorPosition = loosePosition("tail-anchor"), source = loosePosition("tail-source", { serialId: "tail-serial" });
    const anchor = await inventory.stock.receive({ operationId: "anchor", occurredAtEpochMs: time0 + 10, to: anchorPosition, amount: one });
    await inventory.stock.correct({ operationId: "retime-anchor", occurredAtEpochMs: time0 + 20, correctsEventId: anchor.event.eventId,
      reason: "The anchor physically occurred later.", replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0 + 100, to: anchorPosition, amount: one }) });
    const repaired = await inventory.stock.recordHistorical({ operationId: "late-facts", occurredAtEpochMs: time2, reason: "The arrival preceded the anchored departure.",
      assertions: [{ assertionId: "departure", afterEventId: anchor.event.eventId,
        assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 10, from: source, amount: one }) },
      { assertionId: "arrival", assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 50, to: source, amount: one }) }] });
    const assertions = repaired.event.historicalRepair?.assertions ?? [];
    const departure = assertions.find(({ assertionId }) => assertionId === "departure"), arrival = assertions.find(({ assertionId }) => assertionId === "arrival");
    if (departure === undefined || arrival === undefined) throw new Error("The historical fixture lost an assertion.");
    const world = await inventory.read.world();
    const expanded = expandInventoryCountHistory(Object.values(world.projection.events).sort((a, b) => a.recordSequence - b.recordSequence), new Map());
    const order = expanded.map(({ eventId }) => eventId);
    expect(order.indexOf(arrival.event.eventId)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(arrival.event.eventId)).toBeLessThan(order.indexOf(departure.event.eventId));
    const selector = { itemId: "item-a", placementNodeIds: ["tail-source"] };
    /** The delayed departure is absent from the immediately preceding physical-time cut. */
    await inventory.counts.start({ operationId: "start-before", countId: "tail-before", selector, startedAtEpochMs: time0 + 99 });
    await inventory.counts.observe({
      operationId: "observe-before", countId: "tail-before", observedAtEpochMs: time0 + 99,
      observations: [{ position: { ...source, itemRevisionId: "item-a-v2" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }],
    });
    expect((await inventory.counts.reconcile({ operationId: "reconcile-before", countId: "tail-before", completedAtEpochMs: time2 })).event).toBeUndefined();
    await inventory.counts.start({ operationId: "start", countId: "tail", selector, startedAtEpochMs: time0 + 100 });
    await inventory.counts.observe({ operationId: "observe", countId: "tail", observedAtEpochMs: time0 + 100, observations: [] });
    expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "tail", completedAtEpochMs: time2 })).event).toBeUndefined();
  });

  it.each([false, true])("compares corrected anchor deficit intervals by effective chronology (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const one = stockAmount("1", "piece");
    const rootPosition = loosePosition("interval-root");
    const source = loosePosition("interval-source");
    const root = await inventory.stock.receive({
      operationId: "interval-root", occurredAtEpochMs: time0 + 10, to: rootPosition, amount: one,
    });
    const receipt = await inventory.stock.recordHistorical({
      operationId: "interval-receipt", occurredAtEpochMs: time3, reason: "Retain the anchored arrival.",
      assertions: [{ assertionId: "interval-receipt", afterEventId: root.event.eventId,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 20, to: source, amount: one }) }],
    });
    await inventory.stock.recordHistorical({
      operationId: "interval-issue", occurredAtEpochMs: time3, reason: "Retain the known issue.",
      assertions: [{ assertionId: "interval-issue",
        assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 30, from: source, amount: one }) }],
    });
    /** Retiming the same retained root can expose, lengthen, shorten, or remove one interval. */
    function retime(operationId: string, occurredAtEpochMs: number): Parameters<typeof inventory.stock.correct>[0] {
      return {
        operationId, occurredAtEpochMs: time3, correctsEventId: root.event.eventId,
        reason: "Correct the root occurrence.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs, to: rootPosition, amount: one }),
      };
    }
    for (const ending of [40, 50]) {
      const input = retime(`interval-extend-${ending}`, time0 + ending);
      const expected = [{ position: source, startedAtEpochMs: time0 + 30, endedAtEpochMs: time0 + ending }];
      expect(await inventory.stock.planCorrection(input)).toMatchObject({ valid: true, impact: { deficits: expected } });
      const recorded = await inventory.stock.correct(input);
      expect(recorded.event.historicalImpact?.deficits).toMatchObject(expected);
      expect(await inventory.stock.correct(input)).toEqual({ ...recorded, replayed: true });
    }
    const rejecting = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Reject);
    const extension = retime("interval-reject-extension", time0 + 60);
    const revision = (await rejecting.read.world()).revision;
    expect(await rejecting.stock.planCorrection(extension)).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
    await expect(rejecting.stock.correct(extension)).rejects.toThrow("new negative stock interval");
    expect(await backing.readOperation(extension.operationId)).toBeUndefined();
    expect((await rejecting.read.world()).revision).toBe(revision);
    for (const ending of [45, 25]) {
      const input = retime(`interval-improve-${ending}`, time0 + ending);
      expect(await rejecting.stock.planCorrection(input)).toMatchObject({ valid: true, impact: { deficits: [] } });
      const recorded = await rejecting.stock.correct(input);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
    }
    const world = await inventory.read.world();
    expect(world.projection.events[root.event.eventId]).toEqual(root.event);
    expect(world.projection.events[receipt.event.eventId]).toEqual(receipt.event);
  });

  it.each([false, true])("opens a historical deficit at its explicit anchor boundary (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
      undefined, undefined, InventoryDeficitPolicy.Record);
    const one = stockAmount("1", "piece");
    const source = loosePosition("anchored-deficit-source");
    const anchor = await inventory.stock.receive({
      operationId: "deficit-start-anchor", occurredAtEpochMs: time0 + 40,
      to: loosePosition("deficit-start-anchor"), amount: one,
    });
    const receipt = await inventory.stock.receive({
      operationId: "deficit-end", occurredAtEpochMs: time0 + 50, to: source, amount: one,
    });
    const input: InventoryOnceHistoricalRepairInput = {
      operationId: "anchored-deficit-start", occurredAtEpochMs: time3, reason: "Retain the anchored issue.",
      assertions: [{ assertionId: "anchored-deficit-start", afterEventId: anchor.event.eventId,
        assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 20, from: source, amount: one }) }],
    };
    const expected = [{ position: source, startedAtEpochMs: time0 + 40,
      endedAtEpochMs: time0 + 50, endedByEventId: receipt.event.eventId }];
    expect(await inventory.stock.planHistorical(input)).toMatchObject({ valid: true, impact: { deficits: expected } });
    const recorded = await inventory.stock.recordHistorical(input);
    expect(recorded.event.historicalImpact?.deficits).toMatchObject(expected);
    expect(recorded.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 20);
    expect(await inventory.stock.recordHistorical(input)).toEqual({ ...recorded, replayed: true });
  });

  it.each([
    [false, InventoryDeficitPolicy.Reject], [true, InventoryDeficitPolicy.Reject],
    [false, InventoryDeficitPolicy.Record], [true, InventoryDeficitPolicy.Record],
  ] as const)("uses occurrence time for ordinary deficit settlement (canonical=%s, policy=%s)", async (canonical, policy) => {
    for (const receiptTimes of [[20, 25], [20, 40], [35, 40]] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
        undefined, undefined, policy);
      const source = loosePosition("ordinary-interval");
      const root = await inventory.stock.receive({
        operationId: "ordinary-interval-root", occurredAtEpochMs: time0 + 10,
        to: source, amount: stockAmount("2", "piece"),
      });
      const issue = await inventory.stock.issue({
        operationId: "ordinary-interval-issue", occurredAtEpochMs: time0 + 30,
        from: source, amount: stockAmount("2", "piece"),
      });
      for (const receiptTime of receiptTimes) {
        await inventory.stock.receive({
          operationId: `ordinary-arrival-${receiptTime}`, occurredAtEpochMs: time0 + receiptTime,
          to: source, amount: stockAmount("1", "piece"),
        });
      }
      const input: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "ordinary-interval-omit", occurredAtEpochMs: time3, correctsEventId: root.event.eventId,
        reason: "The first receipt duplicated the later recorded arrivals.", replaceWith: (plans) => plans.omit(),
      };
      const shortage = receiptTimes.filter((at) => at > 30).length;
      const revision = (await inventory.read.world()).revision;
      const planned = await inventory.stock.planCorrection(input);
      if (shortage > 0 && policy === InventoryDeficitPolicy.Reject) {
        expect(planned).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(inventory.stock.correct(input)).rejects.toThrow("new negative stock interval");
        expect(await backing.readOperation(input.operationId)).toBeUndefined();
        expect((await inventory.read.world()).revision).toBe(revision);
        continue;
      }
      const expected = shortage === 0 ? [] : [{
        position: source, startedByEventId: issue.event.eventId,
        startedAtEpochMs: time0 + 30, endedAtEpochMs: time0 + 40,
        maximumDeficit: { primary: { quantity: parseQuantity(String(shortage), "piece") } },
      }];
      expect(planned).toMatchObject({ valid: true, impact: { deficits: expected } });
      const recorded = await inventory.stock.correct(input);
      expect(recorded.event.historicalImpact?.deficits).toMatchObject(expected);
      expect(await inventory.read.positions({ itemId: source.itemId, placementNodeIds: ["ordinary-interval"] })).toEqual([]);
      expect(await inventory.stock.correct(input)).toEqual({ ...recorded, replayed: true });
      expect((await inventory.read.world()).projection.events[root.event.eventId]).toEqual(root.event);
    }
  });

  it("avoids pulling unrelated sibling envelopes anchored to the same anchor on indexed historical plan/load", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const one = stockAmount("1", "piece");
    const anchorB = await inventory.stock.receive({
      operationId: "fanout-anchor-b",
      occurredAtEpochMs: time0,
      to: loosePosition("fanout-bin-b"),
      amount: one,
    });
    const receiptA = await inventory.stock.receive({
      operationId: "fanout-receipt-a",
      occurredAtEpochMs: time0 + 1,
      to: loosePosition("fanout-bin-a"),
      amount: one,
    });
    const lateReceiptA = await inventory.stock.receive({
      operationId: "fanout-late-a",
      occurredAtEpochMs: time2,
      to: loosePosition("fanout-bin-a"),
      amount: one,
    });
    for (let index = 0; index < 24; index += 1) {
      await inventory.stock.recordHistorical({
        operationId: `fanout-unrelated-${index}`,
        occurredAtEpochMs: time3,
        reason: "Unrelated historical receipt sharing only the same anchor.",
        assertions: [
          {
            assertionId: `fanout-unrelated-assertion-${index}`,
            afterEventId: anchorB.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 10 + index,
                to: loosePosition(`fanout-other-${index}`),
                amount: one,
              }),
          },
        ],
      });
    }
    const queriedKeys: string[][] = [];
    const originalQuery = storage.queryInventoryEventsByResourceKeys.bind(storage);
    const returnedEventIds = new Set<string>();
    const querySpy = vi
      .spyOn(storage, "queryInventoryEventsByResourceKeys")
      .mockImplementation(async (query) => {
        queriedKeys.push([...query.resourceKeys]);
        const page = await originalQuery(query);
        for (const event of page.events) returnedEventIds.add(event.eventId);
        return page;
      });
    try {
      const planned = await inventory.stock.planHistorical({
        operationId: "fanout-plan-check",
        occurredAtEpochMs: time3,
        reason: "Plan narrow historical repair on bin A + anchor on bin B.",
        assertions: [
          {
            assertionId: "fanout-anchored-a2",
            afterEventId: anchorB.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time1 - 10,
                to: loosePosition("fanout-bin-a"),
                amount: one,
              }),
          },
          {
            assertionId: "fanout-issue-a",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time1,
                from: loosePosition("fanout-bin-a"),
                amount: stockAmount("2", "piece"),
              }),
          },
        ],
      });
      expect(planned.valid).toBe(true);
      expect(returnedEventIds).toEqual(
        new Set([anchorB.event.eventId, receiptA.event.eventId, lateReceiptA.event.eventId])
      );
      expect(queriedKeys.flat()).not.toContain("dep:anchored-to:" + anchorB.event.eventId);
    } finally {
      querySpy.mockRestore();
    }
  });

  it.each([false, true])(
    "rejects omitting an embedded historical assertion whose effective event is still an active anchor (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage);
      const one = stockAmount("1", "piece");
      const firstRepair = await inventory.stock.recordHistorical({
        operationId: "omit-anchor-repair-1",
        occurredAtEpochMs: time3,
        reason: "Add embedded receipt B.",
        assertions: [
          {
            assertionId: "embedded-b",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0,
                to: loosePosition("omit-bin-b"),
                amount: one,
              }),
          },
        ],
      });
      const effectiveBId = firstRepair.event.historicalRepair?.assertions[0]?.event.eventId;
      if (effectiveBId === undefined) throw new Error("Expected effective eventId for embedded-b.");
      await inventory.stock.recordHistorical({
        operationId: "omit-anchor-repair-2",
        occurredAtEpochMs: time3,
        reason: "Anchor receipt A onto embedded B's effective eventId.",
        assertions: [
          {
            assertionId: "anchored-a-on-b",
            afterEventId: effectiveBId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 10,
                to: loosePosition("omit-bin-a"),
                amount: one,
              }),
          },
        ],
      });

      const omitBundle: InventoryOnceHistoricalRepairInput = {
        operationId: "omit-anchor-repair-3",
        occurredAtEpochMs: time3,
        reason: "Attempt to omit embedded-b while anchored-a-on-b still references it.",
        assertions: [],
        omittedAssertionIds: ["embedded-b"],
      };
      const planned = await inventory.stock.planHistorical(omitBundle);
      expect(planned.valid).toBe(false);
      if (!planned.valid) {
        expect(planned.conflict.code).toBe("missing-anchor");
      }
      await expect(inventory.stock.recordHistorical(omitBundle)).rejects.toThrow(/missing afterEventId/i);

      await inventory.stock.recordHistorical({
        operationId: "omit-anchor-cleanup-a",
        occurredAtEpochMs: time3,
        reason: "Remove dependent assertion first, then omitting embedded-b succeeds.",
        assertions: [],
        omittedAssertionIds: ["anchored-a-on-b"],
      });
      const cleanOmit = await inventory.stock.recordHistorical({
        operationId: "omit-anchor-repair-3-after-cleanup",
        occurredAtEpochMs: time3,
        reason: "Omit unused embedded-b cleanly.",
        assertions: [],
        omittedAssertionIds: ["embedded-b"],
      });
      expect(cleanOmit.event.historicalRepair?.omittedAssertionIds).toEqual(["embedded-b"]);
    },
  );

  it("isolates embedded historical count replay identities from ordinary operationIds", async () => {
    const inventory = createTestInventory();
    const bin = loosePosition("namespace-bin");
    const repaired = await inventory.stock.recordHistorical({
      operationId: "repair",
      occurredAtEpochMs: time1,
      reason: "Embedded historical receipt with generated child operationId.",
      assertions: [
        {
          assertionId: "receipt",
          assert: (plans) =>
            plans.receive({
              occurredAtEpochMs: time0,
              to: bin,
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    const generatedChildOperationId =
      repaired.event.historicalRepair?.assertions[0]?.event.operationId;
    if (generatedChildOperationId === undefined) throw new Error("Expected the historical receipt child operation ID.");
    await inventory.stock.receive({
      operationId: generatedChildOperationId,
      occurredAtEpochMs: time2,
      to: bin,
      amount: stockAmount("2", "piece"),
    });
    const reconciled = await inventory.counts.replaceAbsolute({
      countId: "namespace-count",
      operationId: "namespace-count-op",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["namespace-bin"] },
      observedMeasurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("3", "piece") },
        independent: [],
      },
      occurredAtEpochMs: time3,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it.each([false, true])("keeps ordinary same-time stock on its side of an explicit anchor (canonical=%s)", async (canonical) => {
    const bin = loosePosition("tie-bin");
    const anchorBin = loosePosition("anchor-bin");
    const one = stockAmount("1", "piece");
    for (const earlierPieces of ["1", "2"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const { event: anchor } = await inventory.stock.receive({
        operationId: "after-tie-anchor", occurredAtEpochMs: time2, to: anchorBin, amount: one,
      });
      await inventory.stock.receive({
        operationId: "stock-after-tie", occurredAtEpochMs: time2, to: bin, amount: one,
      });
      await inventory.stock.receive({
        operationId: "stock-earlier-physical", occurredAtEpochMs: time1,
        to: bin, amount: stockAmount(earlierPieces, "piece"),
      });
      const request: InventoryOnceHistoricalRepairInput = {
        operationId: "after-tie-issue", occurredAtEpochMs: time3,
        reason: "Account for a physically earlier issue.",
        assertions: [{
          assertionId: "issue", afterEventId: anchor.eventId,
          assert: (plans) => plans.issue({
            occurredAtEpochMs: time2, from: bin, amount: stockAmount("2", "piece"),
          }),
        }],
      };
      expect((await inventory.stock.planHistorical(request)).valid).toBe(earlierPieces === "2");
      if (earlierPieces === "2") {
        await inventory.stock.recordHistorical(request);
        const [remaining] = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["tie-bin"] });
        expect(remaining?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
      }
    }

    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    await inventory.stock.receive({
      operationId: "future-blocker", occurredAtEpochMs: time3, to: bin, amount: one,
    });
    await inventory.stock.receive({
      operationId: "stock-before-tie", occurredAtEpochMs: time2, to: bin, amount: one,
    });
    const { event: anchor } = await inventory.stock.receive({
      operationId: "moved-tie-anchor", occurredAtEpochMs: time2, to: anchorBin, amount: one,
    });
    const request: InventoryOnceHistoricalRepairInput = {
      operationId: "before-tie-issue", occurredAtEpochMs: time3,
      reason: "Account for an issue after the same-time receipt.",
      assertions: [{
        assertionId: "issue", afterEventId: anchor.eventId,
        assert: (plans) => plans.issue({ occurredAtEpochMs: time2, from: bin, amount: one }),
      }],
    };
    expect((await inventory.stock.planHistorical(request)).valid).toBe(true);
    await inventory.stock.recordHistorical(request);
    const [remaining] = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["tie-bin"] });
    expect(remaining?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });

  it.each([false, true])("orders an omitting serial correction before a historical receipt (anchored=%s)", async (anchored) => {
    const inventory = createTestInventory();
    const pos = loosePosition("serial-omit-bin", { serialId: "SN-REUSE" });
    const first = await inventory.stock.receive({
      operationId: "serial-omit-r1",
      occurredAtEpochMs: time0,
      to: pos,
      amount: stockAmount("1", "piece"),
    });
    const anchor = await inventory.stock.receive({
      operationId: "serial-omit-anchor",
      occurredAtEpochMs: time2,
      to: loosePosition("unrelated-anchor-bin"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.correct({
      operationId: "serial-omit-c1",
      occurredAtEpochMs: time1,
      correctsEventId: first.event.eventId,
      reason: "Original serial receipt never arrived.",
      replaceWith: (plans) => plans.omit(),
    });
    await inventory.stock.recordHistorical({
      operationId: "serial-omit-repair",
      occurredAtEpochMs: time2,
      reason: "Serial actually arrived at t2.",
      assertions: [
        {
          assertionId: "serial-arrived-t2",
          ...(anchored ? { afterEventId: anchor.event.eventId } : {}),
          assert: (plans) =>
            plans.receive({
              occurredAtEpochMs: time2,
              to: pos,
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    await inventory.counts.start({
      countId: "serial-omit-count",
      operationId: "serial-omit-start",
      startedAtEpochMs: time2,
      selector: { itemId: "item-a", placementNodeIds: ["serial-omit-bin"] },
    });
    await inventory.counts.observe({
      countId: "serial-omit-count",
      operationId: "serial-omit-observe",
      observedAtEpochMs: time2,
      observations: [
        {
          position: { ...pos, itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "serial-omit-count",
      operationId: "serial-omit-reconcile",
      completedAtEpochMs: time2 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it.each([false, true])(
    "plans and records embedded historical repairs even after an ordinary operation reuses the child operationId (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const bin = loosePosition("reverse-namespace-bin");
      const bundle: InventoryOnceHistoricalRepairInput = {
        operationId: "repair",
        occurredAtEpochMs: time2,
        reason: "Earlier one-piece receipt whose child operationId matches the later ordinary receipt.",
        assertions: [
          {
            assertionId: "receipt",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0,
                to: bin,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const preview = await inventory.stock.planHistorical(bundle);
      expect(preview.valid).toBe(true);
      if (!preview.valid) throw new Error("Expected valid initial repair preview.");
      const generatedChildOperationId =
        preview.event.historicalRepair?.assertions[0]?.event.operationId;
      if (generatedChildOperationId === undefined) throw new Error("Expected the historical receipt child operation ID.");
      await inventory.stock.receive({
        operationId: generatedChildOperationId,
        occurredAtEpochMs: time1,
        to: bin,
        amount: stockAmount("2", "piece"),
      });
      const planned = await inventory.stock.planHistorical(bundle);
      expect(planned.valid).toBe(true);
      await inventory.stock.recordHistorical(bundle);
      const live = await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["reverse-namespace-bin"],
      });
      expect(live).toHaveLength(1);
      expect(live[0]?.measurements.primary.quantity).toEqual(parseQuantity("3", "piece"));
    },
  );

  it.each([false, true])(
    "disambiguates explicit afterEventId anchors between ordinary and embedded providers with the same operation identity (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const binA = loosePosition("anchor-ordinary-bin");
      const binB = loosePosition("anchor-embedded-bin");
      const embeddedRepair = await inventory.stock.recordHistorical({
        operationId: "repair",
        occurredAtEpochMs: time2,
        reason: "Embedded historical receipt at B.",
        assertions: [
          {
            assertionId: "receipt",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0,
                to: binB,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const embeddedEvent = embeddedRepair.event.historicalRepair?.assertions[0]?.event;
      if (embeddedEvent === undefined) throw new Error("Expected the embedded historical receipt.");
      const embeddedEventId = embeddedEvent.eventId;
      const ordinaryA = await inventory.stock.receive({
        operationId: embeddedEvent.operationId,
        occurredAtEpochMs: time2,
        to: binA,
        amount: stockAmount("1", "piece"),
      });
      expect(ordinaryA.event.eventId).not.toBe(embeddedEventId);
      const anchoredIssue: InventoryOnceHistoricalRepairInput = {
        operationId: "issue-after-ordinary-a",
        occurredAtEpochMs: time2 + 10,
        reason: "Issue explicitly anchored after the ordinary receipt at A.",
        assertions: [
          {
            assertionId: "issue-a",
            afterEventId: ordinaryA.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time1,
                from: binA,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const planned = await inventory.stock.planHistorical(anchoredIssue);
      expect(planned.valid).toBe(true);
      await inventory.stock.recordHistorical(anchoredIssue);
      const laterReceipt = await inventory.stock.receive({
        operationId: "later-embedded-bin-receipt",
        occurredAtEpochMs: time2 + 15,
        to: binB,
        amount: stockAmount("2", "piece"),
      });
      expect(laterReceipt.event.eventId).not.toBe(embeddedEventId);
      const liveB = await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["anchor-embedded-bin"],
      });
      expect(liveB[0]?.measurements.primary.quantity).toEqual(parseQuantity("3", "piece"));
      const liveA = await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["anchor-ordinary-bin"],
      });
      expect(liveA).toHaveLength(0);
    },
  );

  it.each([false, true])(
    "keeps embedded historical tuples injective and anchors distinct providers despite identical concatenation (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const binB = loosePosition("tuple-b-bin");
      const binA = loosePosition("tuple-a-bin");
      const repairB = await inventory.stock.recordHistorical({
        operationId: "left",
        occurredAtEpochMs: time1,
        reason: "First embedded tuple receiving at B.",
        assertions: [
          {
            assertionId: "right:historical:tail",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0,
                to: binB,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const repairA = await inventory.stock.recordHistorical({
        operationId: "left:historical:right",
        occurredAtEpochMs: time2,
        reason: "Second embedded tuple receiving at A.",
        assertions: [
          {
            assertionId: "tail",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time1 + 1,
                to: binA,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const eventBId = repairB.event.historicalRepair?.assertions[0]?.event.eventId;
      const eventAId = repairA.event.historicalRepair?.assertions[0]?.event.eventId;
      if (eventAId === undefined || eventBId === undefined) throw new Error("Expected both historical tuple event IDs.");
      expect(eventAId).not.toBe(eventBId);
      const anchored = await inventory.stock.recordHistorical({
        operationId: "consume-tuple-a",
        occurredAtEpochMs: time3,
        reason: "Consume A explicitly anchored after tuple A.",
        assertions: [
          {
            assertionId: "consume-a",
            afterEventId: eventAId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time1 + 1,
                from: binA,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(anchored.event.historicalRepair?.assertions).toHaveLength(1);
      expect(anchored.event.historicalRepair?.assertions[0]?.afterEventId).toBe(eventAId);
      const liveB = await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["tuple-b-bin"],
      });
      expect(liveB[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
      const liveA = await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["tuple-a-bin"],
      });
      expect(liveA).toHaveLength(0);
    },
  );

  it.each([false, true])(
    "brings earlier serial-removal corrections forward during count replay when a later event stops scan (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const posS = loosePosition("serial-prepass-bin", { serialId: "SN-STOP-SCAN" });
      const posOther = loosePosition("serial-prepass-bin", { serialId: "SN-LATER-STOP" });
      const firstReceipt = await inventory.stock.receive({
        operationId: "serial-prepass-r1",
        occurredAtEpochMs: time0,
        to: posS,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.receive({
        operationId: "serial-prepass-r2",
        occurredAtEpochMs: time3,
        to: posOther,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.correct({
        operationId: "serial-prepass-omit-r1",
        occurredAtEpochMs: time1,
        correctsEventId: firstReceipt.event.eventId,
        reason: "First serial receipt never happened.",
        replaceWith: (plans) => plans.omit(),
      });
      await inventory.stock.recordHistorical({
        operationId: "serial-prepass-repair",
        occurredAtEpochMs: time3,
        reason: "Serial arrived at intermediate time.",
        assertions: [
          {
            assertionId: "serial-s-arrived",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time2,
                to: posS,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      await inventory.counts.start({
        countId: "serial-prepass-count",
        operationId: "serial-prepass-start",
        startedAtEpochMs: time2 + 10,
        selector: { itemId: "item-a", placementNodeIds: ["serial-prepass-bin"] },
      });
      await inventory.counts.observe({
        countId: "serial-prepass-count",
        operationId: "serial-prepass-observe",
        observedAtEpochMs: time2 + 10,
        observations: [
          {
            position: { ...posS, itemRevisionId: "item-a-v2" },
            measurements: {
              primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
              independent: [],
            },
          },
        ],
      });
      const reconciled = await inventory.counts.reconcile({
        countId: "serial-prepass-count",
        operationId: "serial-prepass-reconcile",
        completedAtEpochMs: time2 + 20,
      });
      expect(reconciled.event).toBeUndefined();
    },
  );

  it.each([false, true])("keeps same-time serial omissions after their own receipts in a count (canonical=%s)", async (canonical) => {
    for (const repeated of [1, 2]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const placement = "same-time-serial-bin";
      const serial = loosePosition(placement, { serialId: "reused" });
      const other = loosePosition(placement, { serialId: "other" });
      const amount = stockAmount("1", "piece");
      await inventory.stock.receive({ operationId: "other", occurredAtEpochMs: time0, to: other, amount });
      await inventory.stock.receive({
        operationId: "later-barrier", occurredAtEpochMs: time2 + 100,
        to: loosePosition(placement, { serialId: "later" }), amount,
      });
      for (let index = 0; index < repeated; index += 1) {
        const root = await inventory.stock.receive({
          operationId: `receive-${index}`, occurredAtEpochMs: time1, to: serial, amount,
        });
        await inventory.stock.correct({
          operationId: `omit-${index}`, occurredAtEpochMs: time1,
          correctsEventId: root.event.eventId, reason: "The receipt did not occur.",
          replaceWith: (plans) => plans.omit(),
        });
      }
      await inventory.stock.receive({ operationId: "reuse", occurredAtEpochMs: time1 + 10, to: serial, amount });
      await inventory.stock.issue({ operationId: "issue-reused", occurredAtEpochMs: time1 + 20, from: serial, amount });
      await inventory.stock.recordHistorical({
        operationId: "issue-other", occurredAtEpochMs: time3, reason: "Other serial was issued before the count.",
        assertions: [{
          assertionId: "earlier-issue",
          assert: (plans) => plans.issue({ occurredAtEpochMs: time2, from: other, amount }),
        }],
      });
      const countId = "same-time-serial-count";
      const observedAtEpochMs = time2 + 50;
      await inventory.counts.start({
        countId, operationId: "start", startedAtEpochMs: observedAtEpochMs,
        selector: { itemId: "item-a", placementNodeIds: [placement] },
      });
      await inventory.counts.observe({ countId, operationId: "observe", observedAtEpochMs, observations: [] });
      const reconciled = await inventory.counts.reconcile({
        countId, operationId: "reconcile", completedAtEpochMs: time3,
      });
      expect(reconciled.event).toBeUndefined();
    }
  });

  it.each([false, true])("keeps private operation aliases out of correction impact (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const amount = stockAmount("1", "piece");
    const retained = loosePosition("retain");
    const omitted = loosePosition("omit");
    await inventory.stock.receive({ operationId: "receive-retained", occurredAtEpochMs: time0, to: retained, amount });
    const repair = await inventory.stock.recordHistorical({
      operationId: "repair", occurredAtEpochMs: time2, reason: "The stock was detached.",
      assertions: [{ assertionId: "detached", assert: (plans) => plans.detach({ occurredAtEpochMs: time1, from: retained, amount }) }],
    });
    const child = repair.event.historicalRepair?.assertions[0]?.event;
    if (child === undefined) throw new Error("Expected the retained detach assertion.");
    const ordinary = await inventory.stock.receive({
      operationId: child.operationId, occurredAtEpochMs: time2, to: omitted, amount,
    });
    const correction = await inventory.stock.correct({
      operationId: "omit-unrelated", occurredAtEpochMs: time3,
      correctsEventId: ordinary.event.eventId, reason: "The receipt did not occur.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(correction.event.historicalImpact?.affectedEventIds).toEqual([ordinary.event.eventId]);
    expect(correction.event.historicalImpact?.whereaboutsIds).toEqual([]);
    const whereaboutsId = child.stockEffects.find(({ position }) => position.whereaboutsId !== undefined)?.position.whereaboutsId;
    if (whereaboutsId === undefined) throw new Error("Expected the retained child's whereabouts identity.");
    expect(await inventory.read.whereabouts({ whereaboutsIds: [whereaboutsId] })).toHaveLength(1);
  });

  it.each([false, true].flatMap((canonical) => (["supply", "removal"] as const).map((funding) => ({ canonical, funding }))))(
    "funds moved anchored dependents at their effective boundary (canonical=$canonical, funding=$funding)", async ({ canonical, funding }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      const atA = loosePosition("dependent-A", { serialId: "S" });
      const atB = loosePosition("dependent-B", { serialId: "S" });
      const atC = loosePosition("dependent-C", { serialId: "S" });
      const root = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time0, to: atA, amount: one });
      await inventory.stock.receive({ operationId: "later-barrier", occurredAtEpochMs: time0 + 40,
        to: loosePosition("dependent-C", { serialId: "other" }), amount: one });
      const anchor = await inventory.stock.receive({ operationId: "anchor", occurredAtEpochMs: time0 + 25,
        to: loosePosition("dependent-anchor"), amount: one });
      await inventory.stock.correct({ operationId: "funding", occurredAtEpochMs: time0 + 20, correctsEventId: root.event.eventId,
        reason: "Correct the original serial location or remove its mistaken receipt.", replaceWith: (plans) => funding === "supply"
          ? plans.receive({ occurredAtEpochMs: time0, to: atB, amount: one }) : plans.omit() });
      const dependent = await inventory.stock.recordHistorical({ operationId: "dependent", occurredAtEpochMs: time0 + 45,
        reason: "The serial arrived after the explicit anchor.", assertions: [{ assertionId: "arrival", afterEventId: anchor.event.eventId,
          assert: (plans) => funding === "supply"
            ? plans.transfer({ occurredAtEpochMs: time0 + 10, from: atB, toPlacementNodeId: "dependent-C", amount: one })
            : plans.receive({ occurredAtEpochMs: time0 + 10, to: atC, amount: one }) }] });
      await inventory.stock.recordHistorical({ operationId: "issue", occurredAtEpochMs: time0 + 50,
        reason: "The serial left before the later barrier.", assertions: [{ assertionId: "issue",
          assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 30, from: atC, amount: one }) }] });
      // A positive cut before the debit must retain the funded arrival, not just its later empty net result.
      await inventory.counts.start({ operationId: "start-funded", countId: "funded-cut", startedAtEpochMs: time0 + 29,
        selector: { itemId: "item-a", placementNodeIds: ["dependent-C"] } });
      await inventory.counts.observe({ operationId: "observe-funded", countId: "funded-cut", observedAtEpochMs: time0 + 29,
        observations: [{ position: { ...atC, itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }] });
      expect((await inventory.counts.reconcile({ operationId: "reconcile-funded", countId: "funded-cut",
        completedAtEpochMs: time0 + 30 })).event).toBeUndefined();
      await inventory.counts.start({ operationId: "start", countId: "cut", startedAtEpochMs: time0 + 35,
        selector: { itemId: "item-a", placementNodeIds: ["dependent-C"] } });
      await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time0 + 35, observations: [] });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time1 })).event).toBeUndefined();
      expect(dependent.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 10);
    });

  it.each([false, true])(
    "brings forward earlier stock-supplying corrections ahead of a moved predecessor during count replay (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const posA = loosePosition("fund-A", { serialId: "SN-FUND" });
      const posB = loosePosition("fund-B", { serialId: "SN-FUND" });
      const posC = loosePosition("fund-C", { serialId: "SN-FUND" });
      const posCOther = loosePosition("fund-C", { serialId: "SN-OTHER-C" });
      const receiptA = await inventory.stock.receive({
        operationId: "fund-rx-a",
        occurredAtEpochMs: time0 + 10,
        to: posA,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.receive({
        operationId: "fund-rx-c-other",
        occurredAtEpochMs: time0 + 40,
        to: posCOther,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.correct({
        operationId: "fund-correct-to-b",
        occurredAtEpochMs: time0 + 20,
        correctsEventId: receiptA.event.eventId,
        reason: "Serial was actually received into bin B.",
        replaceWith: (plans) =>
          plans.receive({
            occurredAtEpochMs: time0 + 20,
            to: posB,
            amount: stockAmount("1", "piece"),
          }),
      });
      await inventory.stock.transfer({
        operationId: "fund-transfer-b-c",
        occurredAtEpochMs: time0 + 25,
        from: posB,
        toPlacementNodeId: "fund-C",
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.recordHistorical({
        operationId: "fund-historical-issue-c",
        occurredAtEpochMs: time0 + 50,
        reason: "Serial was issued at t30.",
        assertions: [
          {
            assertionId: "issue-sn-fund-t30",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 30,
                from: posC,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      // Observe the funded serial while it is still present, then retain the post-debit empty control.
      await inventory.counts.start({ countId: "fund-count-t29", operationId: "fund-count-start-t29",
        startedAtEpochMs: time0 + 29, selector: { itemId: "item-a", placementNodeIds: ["fund-C"] } });
      await inventory.counts.observe({ countId: "fund-count-t29", operationId: "fund-count-observe-t29",
        observedAtEpochMs: time0 + 29,
        observations: [{ position: { ...posC, itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }] });
      expect((await inventory.counts.reconcile({ countId: "fund-count-t29", operationId: "fund-count-reconcile-t29",
        completedAtEpochMs: time0 + 30 })).event).toBeUndefined();
      await inventory.counts.start({
        countId: "fund-count-t35",
        operationId: "fund-count-start",
        startedAtEpochMs: time0 + 35,
        selector: { itemId: "item-a", placementNodeIds: ["fund-C"] },
      });
      await inventory.counts.observe({
        countId: "fund-count-t35",
        operationId: "fund-count-observe",
        observedAtEpochMs: time0 + 35,
        observations: [],
      });
      const reconciled = await inventory.counts.reconcile({
        countId: "fund-count-t35",
        operationId: "fund-count-reconcile",
        completedAtEpochMs: time0 + 36,
      });
      expect(reconciled.event).toBeUndefined();
    },
  );

  it.each([false, true])(
    "preserves same-anchor caller and envelope tie order and rejects reversed issue-before-receipt order (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const anchor = await inventory.stock.receive({
        operationId: "shared-anchor-root",
        occurredAtEpochMs: time0 + 100,
        to: loosePosition("anchor-other-bin"),
        amount: stockAmount("1", "piece"),
      });
      const targetPos = loosePosition("anchor-target-bin");
      const reversedBundle: InventoryOnceHistoricalRepairInput = {
        operationId: "shared-anchor-reversed",
        occurredAtEpochMs: time1,
        reason: "Reversed issue-before-receipt sharing one anchor must fail negative-stock.",
        assertions: [
          {
            assertionId: "reversed-issue",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: targetPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "reversed-receive",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: targetPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const reversedPlan = await inventory.stock.planHistorical(reversedBundle);
      expect(reversedPlan.valid).toBe(false);
      if (!reversedPlan.valid) {
        expect(reversedPlan.conflict.code).toBe("negative-stock");
      }

      const forwardBundle: InventoryOnceHistoricalRepairInput = {
        operationId: "shared-anchor-forward",
        occurredAtEpochMs: time1,
        reason: "Receive then issue sharing one unrelated anchor at identical physical time.",
        assertions: [
          {
            assertionId: "forward-receive",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: targetPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "forward-issue",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: targetPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const planned = await inventory.stock.planHistorical(forwardBundle);
      expect(planned.valid).toBe(true);
      if (!planned.valid) throw new Error("Expected forward same-anchor bundle to succeed.");
      expect(planned.impact.deficits).toEqual([]);
      const recorded = await inventory.stock.recordHistorical(forwardBundle);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);

      // Second repair envelope anchored to the same root also preserves envelope tie order, and chained anchors work too.
      const secondBin = loosePosition("anchor-second-bin");
      const env1 = await inventory.stock.recordHistorical({
        operationId: "shared-anchor-env1-receive",
        occurredAtEpochMs: time1 + 1,
        reason: "First envelope receives 1 piece after shared anchor.",
        assertions: [
          {
            assertionId: "env1-receive",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: secondBin,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const env1ChildEventId =
        env1.event.historicalRepair?.assertions[0]?.event.eventId;
      expect(env1ChildEventId).toBeDefined();
      const env2 = await inventory.stock.recordHistorical({
        operationId: "shared-anchor-env2-issue",
        occurredAtEpochMs: time1 + 2,
        reason: "Second envelope issues 1 piece sharing the same anchor at equal physical time.",
        assertions: [
          {
            assertionId: "env2-issue",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: secondBin,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(env2.event.historicalImpact?.deficits).toEqual([]);
      const thirdBin = loosePosition("anchor-chained-bin");
      const chainParent = await inventory.stock.recordHistorical({
        operationId: "shared-anchor-chain-receive",
        occurredAtEpochMs: time1 + 3,
        reason: "Receive to chain child issue against directly.",
        assertions: [
          {
            assertionId: "chain-parent-receive",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: thirdBin,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const chainParentEventId =
        chainParent.event.historicalRepair?.assertions[0]?.event.eventId;
      if (chainParentEventId === undefined) {
        throw new Error("Expected effective eventId from chained parent repair.");
      }
      const chainChild = await inventory.stock.recordHistorical({
        operationId: "shared-anchor-chain-issue",
        occurredAtEpochMs: time1 + 4,
        reason: "Chained issue anchored to child receipt.",
        assertions: [
          {
            assertionId: "chain-child-issue",
            afterEventId: chainParentEventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: thirdBin,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(chainChild.event.historicalImpact?.deficits).toEqual([]);

      // Mixed same-time siblings: an unanchored receipt followed by an anchored issue at equal physical time must keep caller order.
      const mixedPos = loosePosition("anchor-mixed-bin");
      const mixedReversed = await inventory.stock.planHistorical({
        operationId: "mixed-anchor-reversed",
        occurredAtEpochMs: time1 + 5,
        reason: "Unanchored issue before anchored receipt must fail negative-stock.",
        assertions: [
          {
            assertionId: "mixed-rev-issue",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: mixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "mixed-rev-receive",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: mixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(mixedReversed.valid).toBe(false);
      if (!mixedReversed.valid) {
        expect(mixedReversed.conflict.code).toBe("negative-stock");
      }
      const mixedForwardBundle: InventoryOnceHistoricalRepairInput = {
        operationId: "mixed-anchor-forward",
        occurredAtEpochMs: time1 + 6,
        reason: "Unanchored receipt followed by anchored issue at identical physical time.",
        assertions: [
          {
            assertionId: "mixed-fwd-receive",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: mixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "mixed-fwd-issue",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: mixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const mixedPlanned = await inventory.stock.planHistorical(mixedForwardBundle);
      expect(mixedPlanned.valid).toBe(true);
      if (!mixedPlanned.valid) throw new Error("Expected mixed same-time forward bundle to succeed.");
      expect(mixedPlanned.impact.deficits).toEqual([]);
      const mixedRecorded = await inventory.stock.recordHistorical(mixedForwardBundle);
      expect(mixedRecorded.event.historicalImpact?.deficits).toEqual([]);

      // Also verify across separate envelopes (unanchored receipt envelope, then anchored issue envelope at identical physical time).
      const mixedCrossPos = loosePosition("anchor-mixed-cross-bin");
      await inventory.stock.recordHistorical({
        operationId: "mixed-cross-rx",
        occurredAtEpochMs: time1 + 7,
        reason: "Unanchored receipt envelope.",
        assertions: [
          {
            assertionId: "mixed-cross-receive",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: mixedCrossPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      const mixedCrossIssue = await inventory.stock.recordHistorical({
        operationId: "mixed-cross-iss",
        occurredAtEpochMs: time1 + 8,
        reason: "Anchored issue envelope sharing time with earlier unanchored receipt.",
        assertions: [
          {
            assertionId: "mixed-cross-issue",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: mixedCrossPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(mixedCrossIssue.event.historicalImpact?.deficits).toEqual([]);

      // Under InventoryDeficitPolicy.Record as well, mixed same-time caller order must not record a fictitious deficit.
      const recordStorage = canonical
        ? canonicalForwardingStorage(createInMemoryInventoryDurableStorage())
        : createInMemoryInventoryDurableStorage();
      const recordInventory = createTestInventory(
        recordStorage,
        undefined,
        undefined,
        InventoryDeficitPolicy.Record
      );
      const recordAnchor = await recordInventory.stock.receive({
        operationId: "mixed-record-anchor",
        occurredAtEpochMs: time0 + 100,
        to: loosePosition("anchor-record-other-bin"),
        amount: stockAmount("1", "piece"),
      });
      const recordMixedPos = loosePosition("anchor-record-mixed-bin");
      const recordMixed = await recordInventory.stock.recordHistorical({
        operationId: "mixed-record-forward",
        occurredAtEpochMs: time1 + 9,
        reason: "Unanchored receipt followed by anchored issue under Record mode.",
        assertions: [
          {
            assertionId: "mixed-rec-receive",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: recordMixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "mixed-rec-issue",
            afterEventId: recordAnchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: recordMixedPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(recordMixed.event.historicalImpact?.deficits).toEqual([]);
      expect(await recordInventory.read.positions({ itemId: "item-a", placementNodeIds: ["anchor-record-mixed-bin"] })).toEqual([]);

      // Separate independent same-time anchors (receive after B, then issue after A) and unrelated later/earlier history must keep caller order and storage parity.
      const anchorB = await inventory.stock.receive({
        operationId: "separate-anchor-b",
        occurredAtEpochMs: time0 + 100,
        to: loosePosition("anchor-b-bin"),
        amount: stockAmount("1", "piece"),
      });
      const sepPos = loosePosition("anchor-separate-ab-bin");
      const sepForward = await inventory.stock.planHistorical({
        operationId: "separate-anchor-forward",
        occurredAtEpochMs: time1 + 10,
        reason: "Receive after anchor B then issue after earlier anchor A at equal physical time.",
        assertions: [
          {
            assertionId: "sep-receive-after-b",
            afterEventId: anchorB.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: sepPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "sep-issue-after-a",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: sepPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(sepForward.valid).toBe(true);
      if (!sepForward.valid) throw new Error("Expected compatible separate-anchor bundle to pass.");
      expect(sepForward.impact.deficits).toEqual([]);

      // Unrelated later Q (t110) and earlier R (t95) after an anchor must not shift unanchored-then-anchored same-time ordering.
      await inventory.stock.receive({
        operationId: "parity-unrelated-q-t110",
        occurredAtEpochMs: time0 + 110,
        to: loosePosition("parity-q-bin"),
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.receive({
        operationId: "parity-unrelated-r-t95",
        occurredAtEpochMs: time0 + 95,
        to: loosePosition("parity-r-bin"),
        amount: stockAmount("1", "piece"),
      });
      const parityPos = loosePosition("parity-target-bin");
      const parityForward = await inventory.stock.planHistorical({
        operationId: "parity-mixed-forward",
        occurredAtEpochMs: time1 + 11,
        reason: "Unanchored receipt then anchored issue after unrelated t110/t95 events.",
        assertions: [
          {
            assertionId: "parity-fwd-rx",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: parityPos,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "parity-fwd-iss",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: parityPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(parityForward.valid).toBe(true);
      const laterFundingNegative = await inventory.stock.planHistorical({
        operationId: "parity-later-funding-reject",
        occurredAtEpochMs: time1 + 12,
        reason: "Later t101 unanchored receipt cannot fund an earlier t100 anchored issue.",
        assertions: [
          {
            assertionId: "parity-neg-rx-101",
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 101,
                to: loosePosition("parity-neg-bin"),
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "parity-neg-iss-100",
            afterEventId: anchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: loosePosition("parity-neg-bin"),
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(laterFundingNegative.valid).toBe(false);
      if (!laterFundingNegative.valid) {
        expect(laterFundingNegative.conflict.code).toBe("negative-stock");
      }

      // A same-time unrelated anchor recorded after a later t110 receipt on X must not let a t100 issue on X borrow t110 stock.
      const xPos = loosePosition("anchor-cutoff-x");
      const yAnchorPos = loosePosition("anchor-cutoff-y");
      await inventory.stock.receive({
        operationId: "cutoff-x-t110",
        occurredAtEpochMs: time0 + 110,
        to: xPos,
        amount: stockAmount("1", "piece"),
      });
      const yAnchor = await inventory.stock.receive({
        operationId: "cutoff-y-t100",
        occurredAtEpochMs: time0 + 100,
        to: yAnchorPos,
        amount: stockAmount("1", "piece"),
      });
      const cutoffRejected = await inventory.stock.planHistorical({
        operationId: "cutoff-issue-t100-reject",
        occurredAtEpochMs: time1 + 13,
        reason: "Issue at t100 anchored to Y must not borrow X received at t110.",
        assertions: [
          {
            assertionId: "cutoff-issue-x",
            afterEventId: yAnchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: xPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(cutoffRejected.valid).toBe(false);
      if (!cutoffRejected.valid) {
        expect(cutoffRejected.conflict.code).toBe("negative-stock");
      }

      // Under Record mode, the same t100 anchored issue records a t100-t110 deficit rather than borrowing t110 free.
      const cutoffRecordStorage = canonical
        ? canonicalForwardingStorage(createInMemoryInventoryDurableStorage())
        : createInMemoryInventoryDurableStorage();
      const cutoffRecordInventory = createTestInventory(
        cutoffRecordStorage,
        undefined,
        undefined,
        InventoryDeficitPolicy.Record
      );
      await cutoffRecordInventory.stock.receive({
        operationId: "cutoff-rec-x-t110",
        occurredAtEpochMs: time0 + 110,
        to: xPos,
        amount: stockAmount("1", "piece"),
      });
      const recYAnchor = await cutoffRecordInventory.stock.receive({
        operationId: "cutoff-rec-y-t100",
        occurredAtEpochMs: time0 + 100,
        to: yAnchorPos,
        amount: stockAmount("1", "piece"),
      });
      const cutoffRecorded = await cutoffRecordInventory.stock.recordHistorical({
        operationId: "cutoff-issue-t100-record",
        occurredAtEpochMs: time1 + 14,
        reason: "Record mode must observe the t100-t110 deficit across an unrelated anchor.",
        assertions: [
          {
            assertionId: "cutoff-rec-issue-x",
            afterEventId: recYAnchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: xPos,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(cutoffRecorded.event.historicalImpact?.deficits).toHaveLength(1);
      expect(cutoffRecorded.event.historicalImpact?.deficits[0]?.startedAtEpochMs).toBe(time0 + 100);
      expect(cutoffRecorded.event.historicalImpact?.deficits[0]?.endedAtEpochMs).toBe(time0 + 110);

      // Passing control: an earlier t90 receipt on X still funds the t100 anchored issue without deficit.
      const fundedX = loosePosition("anchor-cutoff-funded-x");
      await inventory.stock.receive({
        operationId: "cutoff-funded-t90",
        occurredAtEpochMs: time0 + 90,
        to: fundedX,
        amount: stockAmount("1", "piece"),
      });
      const fundedYAnchor = await inventory.stock.receive({
        operationId: "cutoff-funded-y-t100",
        occurredAtEpochMs: time0 + 100,
        to: loosePosition("anchor-cutoff-funded-y"),
        amount: stockAmount("1", "piece"),
      });
      const fundedPlan = await inventory.stock.planHistorical({
        operationId: "cutoff-funded-issue-t100",
        occurredAtEpochMs: time1 + 15,
        reason: "Earlier t90 receipt funds the t100 anchored issue.",
        assertions: [
          {
            assertionId: "cutoff-funded-issue",
            afterEventId: fundedYAnchor.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: fundedX,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(fundedPlan.valid).toBe(true);
      if (!fundedPlan.valid) throw new Error("Expected t90 funded control to pass.");
      expect(fundedPlan.impact.deficits).toEqual([]);

      // Conflicting t110 barrier on X sitting between independent anchor A (t100) and anchor B (t100):
      // receive(X, t100, after: B) then issue(X, t100, after: A) must pull [B, receive(X)] ahead of the t110 barrier.
      const barrierX = loosePosition("anchor-barrier-x");
      const barrierRecordStorage = canonical
        ? canonicalForwardingStorage(createInMemoryInventoryDurableStorage())
        : createInMemoryInventoryDurableStorage();
      for (const policy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
        const barrierStorage =
          policy === InventoryDeficitPolicy.Reject ? storage : barrierRecordStorage;
        const barrierInventory = createTestInventory(
          barrierStorage,
          undefined,
          undefined,
          policy
        );
        const barrierAnchorA = await barrierInventory.stock.receive({
          operationId: `barrier-a-${policy}`,
          occurredAtEpochMs: time0 + 100,
          to: loosePosition(`barrier-a-bin-${policy}`),
          amount: stockAmount("1", "piece"),
        });
        const laterReceipt = await barrierInventory.stock.receive({
          operationId: `barrier-rx-t110-${policy}`,
          occurredAtEpochMs: time0 + 110,
          to: barrierX,
          amount: stockAmount("1", "piece"),
        });
        const barrierAnchorB = await barrierInventory.stock.receive({
          operationId: `barrier-b-${policy}`,
          occurredAtEpochMs: time0 + 100,
          to: loosePosition(`barrier-b-bin-${policy}`),
          amount: stockAmount("1", "piece"),
        });
        const barrierBundle: InventoryOnceHistoricalRepairInput = {
          operationId: `barrier-repair-${policy}`,
          occurredAtEpochMs: time1 + 16,
          reason: "Same-time receive after B then issue after A with t110 barrier on X between A and B.",
          assertions: [
            {
              assertionId: "barrier-rx-after-b",
              afterEventId: barrierAnchorB.event.eventId,
              assert: (plans) =>
                plans.receive({
                  occurredAtEpochMs: time0 + 100,
                  to: barrierX,
                  amount: stockAmount("1", "piece"),
                }),
            },
            {
              assertionId: "barrier-iss-after-a",
              afterEventId: barrierAnchorA.event.eventId,
              assert: (plans) =>
                plans.issue({
                  occurredAtEpochMs: time0 + 100,
                  from: barrierX,
                  amount: stockAmount("1", "piece"),
                }),
            },
          ],
        };
        const barrierPlanned = await barrierInventory.stock.planHistorical(barrierBundle);
        expect(barrierPlanned.valid).toBe(true);
        if (!barrierPlanned.valid) throw new Error(`Expected barrier plan valid under ${policy}.`);
        expect(barrierPlanned.impact.deficits).toEqual([]);
        const barrierRecorded = await barrierInventory.stock.recordHistorical(barrierBundle);
        expect(barrierRecorded.event.historicalImpact?.deficits).toEqual([]);
        const retained = (await barrierInventory.read.events()).events;
        const assertions = barrierRecorded.event.historicalRepair?.assertions ?? [];
        const receive = assertions.find(({ assertionId }) => assertionId === "barrier-rx-after-b");
        const issue = assertions.find(({ assertionId }) => assertionId === "barrier-iss-after-a");
        if (receive === undefined || issue === undefined) throw new Error("Expected the retained barrier receipt and issue.");
        const barrierIds = [receive.event.eventId, issue.event.eventId, laterReceipt.event.eventId];
        const order = expandInventoryCountHistory(retained, new Map()).map(({ eventId }) => eventId);
        expect(order.filter((eventId) => barrierIds.includes(eventId))).toEqual(barrierIds);
        expect(order.indexOf(barrierAnchorB.event.eventId)).toBeLessThan(order.indexOf(receive.event.eventId));
        expect(order).toContain(barrierAnchorA.event.eventId);
    expect(order).toContain(barrierAnchorB.event.eventId);
    expect(order.indexOf(barrierAnchorA.event.eventId)).toBeLessThan(order.indexOf(issue.event.eventId));
      }

      // Contrasting negative control: if the funding receipt is anchored after a future (t120) event B_late,
      // it cannot move ahead of the t110 barrier to fund a t100 issue after A.
      const futureAnchorX = loosePosition("anchor-barrier-future-x");
      const futureAnchorA = await inventory.stock.receive({
        operationId: "barrier-future-a",
        occurredAtEpochMs: time0 + 100,
        to: loosePosition("barrier-future-a-bin"),
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.receive({
        operationId: "barrier-future-rx-t110",
        occurredAtEpochMs: time0 + 110,
        to: futureAnchorX,
        amount: stockAmount("1", "piece"),
      });
      const futureAnchorBLate = await inventory.stock.receive({
        operationId: "barrier-future-b-t120",
        occurredAtEpochMs: time0 + 120,
        to: loosePosition("barrier-future-b-bin"),
        amount: stockAmount("1", "piece"),
      });
      const futureBlocked = await inventory.stock.planHistorical({
        operationId: "barrier-future-blocked",
        occurredAtEpochMs: time1 + 17,
        reason: "Funding receipt anchored after t120 B_late cannot move ahead of t110 barrier.",
        assertions: [
          {
            assertionId: "barrier-future-rx",
            afterEventId: futureAnchorBLate.event.eventId,
            assert: (plans) =>
              plans.receive({
                occurredAtEpochMs: time0 + 100,
                to: futureAnchorX,
                amount: stockAmount("1", "piece"),
              }),
          },
          {
            assertionId: "barrier-future-iss",
            afterEventId: futureAnchorA.event.eventId,
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 100,
                from: futureAnchorX,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      });
      expect(futureBlocked.valid).toBe(false);
      if (!futureBlocked.valid) {
        expect(futureBlocked.conflict.code).toBe("negative-stock");
      }
    },
  );

  it.each([false, true])(
    "includes participating replacement-side events in historicalImpact.affectedEventIds during receipt relocation corrections (canonical=%s)",
    async (canonical) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const oldPos = loosePosition("impact-old-bin");
      const newPos = loosePosition("impact-new-bin");
      const thirdPos = loosePosition("impact-third-bin");
      const oldRoot = await inventory.stock.receive({
        operationId: "impact-old-rx",
        occurredAtEpochMs: time0 + 100,
        to: oldPos,
        amount: stockAmount("1", "piece"),
      });
      const unrelated = await inventory.stock.receive({
        operationId: "impact-third-rx",
        occurredAtEpochMs: time0 + 150,
        to: thirdPos,
        amount: stockAmount("1", "piece"),
      });
      const newRx = await inventory.stock.receive({
        operationId: "impact-new-rx",
        occurredAtEpochMs: time0 + 200,
        to: newPos,
        amount: stockAmount("1", "piece"),
      });
      const newIssue = await inventory.stock.issue({
        operationId: "impact-new-issue",
        occurredAtEpochMs: time0 + 300,
        from: newPos,
        amount: stockAmount("1", "piece"),
      });
      const correctionInput: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "impact-relocate-correction",
        occurredAtEpochMs: time1,
        correctsEventId: oldRoot.event.eventId,
        reason: "Receipt actually landed in new bin at t100.",
        replaceWith: (plans) =>
          plans.receive({
            occurredAtEpochMs: time0 + 100,
            to: newPos,
            amount: stockAmount("1", "piece"),
          }),
      };
      const preview = await inventory.stock.planCorrection(correctionInput);
      expect(preview.valid).toBe(true);
      if (!preview.valid) throw new Error("Expected relocation correction preview to succeed.");
      expect(preview.impact.affectedEventIds).toContain(oldRoot.event.eventId);
      expect(preview.impact.affectedEventIds).toContain(newRx.event.eventId);
      expect(preview.impact.affectedEventIds).toContain(newIssue.event.eventId);
      expect(preview.impact.affectedEventIds).not.toContain(unrelated.event.eventId);

      const committed = await inventory.stock.correct(correctionInput);
      expect(committed.event.historicalImpact?.affectedEventIds).toEqual(preview.impact.affectedEventIds);
    },
  );

  it("isolates historical detach and missing cohorts from ordinary commands using scoped ids and preserves them via outputOf", async () => {
    const inventory = createTestInventory();
    const src = loosePosition("cohort-src");
    await inventory.stock.receive({
      operationId: "cohort-rx-src",
      occurredAtEpochMs: time0,
      to: src,
      amount: stockAmount("3", "piece"),
    });
    const collidingOperationId = "inventory:historical-assertion:op:cohort-repair:hist-detach";
    const ordinaryDetach = await inventory.stock.detach({
      operationId: collidingOperationId,
      occurredAtEpochMs: time1,
      from: src,
      amount: stockAmount("1", "piece"),
    });

    const recorded = await inventory.stock.recordHistorical({
      operationId: "cohort-repair",
      occurredAtEpochMs: time2,
      reason: "Isolate historical detach cohort while letting sibling assertion place via outputOf.",
      assertions: [
        {
          assertionId: "hist-detach",
          assert: (plans) =>
            plans.detach({
              occurredAtEpochMs: time0 + 10,
              from: src,
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "hist-place",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time0 + 20,
              from: plans.outputOf("hist-detach"),
              into: "cohort-dst",
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "hist-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time0 + 30,
              from: src,
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    expect(recorded.event.historicalRepair?.assertions[0]?.event.operationId).toBe(collidingOperationId);
    expect(recorded.event.historicalImpact?.deficits).toEqual([]);
    const placed = await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["cohort-dst"],
    });
    expect(placed[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));

    const whereabouts = await inventory.read.whereabouts({ itemIds: ["item-a"] });
    expect(whereabouts).toHaveLength(2);
    const ids = new Set(whereabouts.map((entry) => entry.whereaboutsId));
    expect(ids.size).toBe(2);
    const ordinaryId = ordinaryDetach.event.stockEffects.find(
      (effect) => effect.position.whereaboutsId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor > 0
    )?.position.whereaboutsId;
    const historicalId = recorded.event.historicalRepair?.assertions.find(
      (assertion) => assertion.assertionId === "hist-detach"
    )?.event.stockEffects.find(
      (effect) => effect.position.whereaboutsId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor > 0
    )?.position.whereaboutsId;
    const missingId = recorded.event.historicalRepair?.assertions.find(
      (assertion) => assertion.assertionId === "hist-missing"
    )?.event.stockEffects.find(
      (effect) => effect.position.whereaboutsId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor > 0
    )?.position.whereaboutsId;
    if (ordinaryId === undefined || historicalId === undefined || missingId === undefined) {
      throw new Error("Expected the ordinary, historical detach, and historical missing cohort identities.");
    }
    expect(ids).toEqual(new Set([ordinaryId, missingId]));
    const missingCohort = whereabouts.find((entry) => entry.whereaboutsId === missingId);
    expect(missingCohort?.resolved).toBe(false);
    expect(missingCohort?.currentPositions).toHaveLength(1);
    expect(missingCohort?.currentPositions[0]?.key.whereaboutsState).toBe(InventoryStockWhereaboutsState.Missing);
    expect(missingCohort?.currentPositions[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    expect(ordinaryId).not.toBe(historicalId);
    expect(ids.has(historicalId)).toBe(false);
    const ordinaryCohort = whereabouts.find((entry) => entry.whereaboutsId === ordinaryId);
    expect(ordinaryCohort?.currentPositions[0]?.measurements.primary.quantity).toEqual(
      parseQuantity("1", "piece")
    );
  });

  it.each([
    { canonical: false, sourceTime: 15 },
    { canonical: true, sourceTime: 15 },
    { canonical: false, sourceTime: 25 },
    { canonical: true, sourceTime: 25 },
  ])(
    "uses physical time for relocated stock predecessors (canonical=$canonical, sourceTime=$sourceTime)",
    async ({ canonical, sourceTime }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical
        ? canonicalForwardingStorage(backing)
        : backing;
      const inventory = createTestInventory(storage);
      const binB = loosePosition("funded-bin-b", { serialId: "FUNDED-S1" });
      const binC = loosePosition("funded-bin-c", { serialId: "FUNDED-S1" });
      await inventory.stock.receive({
        operationId: "funded-rx-c-t40",
        occurredAtEpochMs: time0 + 40,
        to: binC,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.issue({
        operationId: "funded-issue-c-t45",
        occurredAtEpochMs: time0 + 45,
        from: binC,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.receive({
        operationId: "funded-rx-b",
        occurredAtEpochMs: time0 + sourceTime,
        to: binB,
        amount: stockAmount("1", "piece"),
      });
      await inventory.stock.transfer({
        operationId: "funded-tx-bc-t20",
        occurredAtEpochMs: time0 + 20,
        from: binB,
        toPlacementNodeId: "funded-bin-c",
        amount: stockAmount("1", "piece"),
      });

      const repairInput: InventoryOnceHistoricalRepairInput = {
        operationId: "funded-issue-c-t30",
        occurredAtEpochMs: time1,
        reason: "Record the issue at C after the transfer from B.",
        assertions: [
          {
            assertionId: "funded-iss-c",
            assert: (plans) =>
              plans.issue({
                occurredAtEpochMs: time0 + 30,
                from: binC,
                amount: stockAmount("1", "piece"),
              }),
          },
        ],
      };
      const planned = await inventory.stock.planHistorical(repairInput);
      if (sourceTime > 20) {
        expect(planned).toMatchObject({
          valid: false,
          conflict: {
            // The temporal shortage predates this repair; its unavailable provenance still rejects.
            code: "invalid-history",
            message: expect.stringContaining("provenance source"),
          },
        });
        return;
      }
      expect(planned.valid).toBe(true);
      if (!planned.valid) throw new Error(planned.conflict.message);
      expect(planned.impact.deficits).toEqual([]);

      const recorded = await inventory.stock.recordHistorical(repairInput);
      expect(recorded.event.historicalImpact?.deficits).toEqual([]);
      expect(
        await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["funded-bin-c"] })
      ).toEqual([]);
    }
  );
});

/** A net-zero lot transformation can retire a serial by settling pre-existing debt. */
it.each([false, true])("advances retirement ownership for a debt-settling transform and rejects reopening its serial debt (canonical=%s)",
  /** Preserve the same genuine H1 retirement, H2 replacement ownership and H3 omission contract. */
  async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
      undefined, undefined, InventoryDeficitPolicy.Record);
    const serialId = "DEBT-TRANSFORM-CAB";
    const positive = loosePosition("debt-transform-P", { serialId, lotId: "debt-transform-A" });
    const debt = loosePosition("debt-transform-Q", { serialId, lotId: "debt-transform-B" });
    await inventory.stock.receive({
      operationId: "debt-transform-receive", occurredAtEpochMs: time0,
      to: loosePosition("debt-transform-P", { lotId: "debt-transform-A" }), amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "debt-transform-individualize", occurredAtEpochMs: time1,
      from: loosePosition("debt-transform-P", { lotId: "debt-transform-A" }), amount: stockAmount("1", "piece"),
      serialId, asPlacementNode: { category: "cabinet" },
    });
    /** Ordinary Record issue preserves the real positive serial and records a separate exact debt. */
    await inventory.stock.issue({
      operationId: "debt-transform-record-debt", occurredAtEpochMs: time2,
      from: debt, amount: stockAmount("1", "piece"),
    });
    const selector = { itemId: "item-a", serialIds: [serialId] };
    const originalRows = await inventory.read.positions(selector);
    expect(originalRows).toHaveLength(2);
    expect(originalRows).toEqual(expect.arrayContaining([
      { key: { ...positive, itemRevisionId: "item-a-v2" }, measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) },
      { key: { ...debt, itemRevisionId: "item-a-v2" }, measurements: scalarInventoryMeasurements("pieces", parseQuantity("-1", "piece")) },
    ]));
    const originalNode = await inventory.read.placementNode(serialId);
    expect(originalNode?.retiredByEventId).toBeUndefined();
    expect(originalNode?.definition.embodiedBy).toEqual({ itemId: "item-a", serialId });
    /** Explicit real lot endpoints avoid a serial self-genealogy edge. */
    const consume = [{
      position: positive, itemRevisionId: "item-a-v2", amount: stockAmount("1", "piece"),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "debt-transform-A" },
    }];
    const produce = [{
      position: debt, itemRevisionId: "item-a-v2", amount: stockAmount("1", "piece"),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "debt-transform-B" },
    }];
    const first = await inventory.stock.recordHistorical({
      operationId: "debt-transform-H1", occurredAtEpochMs: time3, reason: "Retain the earlier debt-settling transformation.",
      assertions: [{
        assertionId: "debt-transform-assertion-a",
        assert: (plans) => plans.transform({ occurredAtEpochMs: time2 + 1, consume, produce }),
      }],
    });
    /** H1 removes the final positive serial while its credit settles the already-present debt. */
    expect(backing.readSegmentedPlacementNode(serialId)).toEqual({ ...originalNode, retiredByEventId: first.event.eventId });
    expect(await inventory.read.positions(selector)).toEqual([]);
    const beforeReplacement = await backing.readWorld();
    const replacement = await inventory.stock.recordHistorical({
      operationId: "debt-transform-H2", occurredAtEpochMs: time3, reason: "Replace the transformation assertion at the same physical cut.",
      omittedAssertionIds: ["debt-transform-assertion-a"],
      assertions: [{
        assertionId: "debt-transform-assertion-b",
        assert: (plans) => plans.transform({ occurredAtEpochMs: time2 + 1, consume, produce }),
      }],
    });
    /** Inspect the indexed owner before a world read could reconstruct missing metadata. */
    expect(backing.readSegmentedPlacementNode(serialId)).toEqual({ ...originalNode, retiredByEventId: replacement.event.eventId });
    expect(beforeReplacement.projection.placementNodes[serialId]?.retiredByEventId).toBe(first.event.eventId);
    expect(replacement.event.stockEffects).toEqual([]);
    expect(await inventory.read.positions(selector)).toEqual([]);
    const restore: InventoryOnceHistoricalRepairInput = {
      operationId: "debt-transform-H3", occurredAtEpochMs: time3, reason: "The historical transformation did not occur.",
      assertions: [], omittedAssertionIds: ["debt-transform-assertion-b"],
    };
    const beforeRestore = backing.readSegmentedStockHead();
    const planned = await inventory.stock.planHistorical(restore);
    /** Omitting the settlement would reopen serial debt beyond its actual historical closure. */
    expect(planned).toMatchObject({
      valid: false,
      conflict: { code: "serialized-deficit", eventId: "inventory:event:debt-transform-record-debt" },
    });
    await expect(inventory.stock.recordHistorical(restore)).rejects.toThrow(
      "Historical replay cannot represent a negative serialized resource",
    );
    expect(backing.readSegmentedStockHead()).toEqual(beforeRestore);
    expect(backing.readSegmentedPlacementNode(serialId)).toEqual({ ...originalNode, retiredByEventId: replacement.event.eventId });
    expect(await inventory.read.positions(selector)).toEqual([]);
    expect(await backing.readOperation(restore.operationId)).toBeUndefined();
  });
