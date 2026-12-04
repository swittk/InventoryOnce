import { describe, expect, it, vi } from "vitest";
import {
  InventoryEventKind,
  InventoryTransferStatus,
  inventoryStockSelector,
  packageAmount,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
  type InventoryOncePrepareTransferInput,
  type InventoryStockPositionKey,
} from "../src/index.js";
import { inventoryStockPositionMatchesSelector } from "../src/kernel.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Author one package Prepare whose optional item revision may repeat the immutable package owner. */
function packageOwnerPrepare(itemRevisionId?: string): InventoryOncePrepareTransferInput {
  return {
    /** One durable identity shared by equivalent package-owner spellings. */
    operationId: "package-owner-prepare",
    /** Physical occurrence after the real packaged receipt. */
    occurredAtEpochMs: time1,
    /** Stable transfer identity retained by every retry. */
    transferId: "PACKAGE-OWNER",
    /** Transit placement fixed by the original Prepare. */
    transitPlacementNodeId: "revision-transit",
    /** Physical destination fixed by the original Prepare. */
    destinationPlacementNodeId: "revision-destination",
    /** A package amount fixes item-a-v2 even when this line omits itemRevisionId. */
    lines: [{
      /** Stable authored line identity used to match retained event evidence. */
      lineId: "package",
      /** Ordinary source position leaves package identity to the amount. */
      from: loosePosition("revision-source"),
      /** One intact package contains exactly 24 pieces under item-a-v2. */
      amount: packageAmount(1, "item-a-box-24-v1"),
      ...(itemRevisionId === undefined ? {} : {
        /** Optional redundant owner declaration; item-a-v1 is a genuine conflicting revision. */
        itemRevisionId,
      }),
    }],
  };
}

/** Publish two intact packages so a successful Prepare leaves one free and one transfer-owned package. */
async function receivePackageOwnerStock(inventory: ReturnType<typeof createTestInventory>): Promise<void> {
  await inventory.stock.receive({
    /** Real receipt identity, distinct from every Prepare under test. */
    operationId: "package-owner-stock",
    /** Supply predates the transfer occurrence. */
    occurredAtEpochMs: time0,
    /** Physical ordinary source; packageAmount supplies its exact package revision. */
    to: loosePosition("revision-source"),
    /** Two 24-piece packages leave a positive ordinary partition after preparation. */
    amount: packageAmount(2, "item-a-box-24-v1"),
  });
}

describe("indexed first-class transfer lifecycle", () => {
  it.each(["head", "operation", "journal"] as const)("preserves transfer planning failure when the diagnostic %s read fails", async (probe) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receivePackageOwnerStock(inventory);

    /** Retain the accepted publication before a dependency read fails. */
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Selected dependency read failed.");
    const probeError = new Error("Diagnostic publication head failed.");
    /** Only the selected diagnostic after dependency failure rejects. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
      if (dependencyFailed && probe === "head") { diagnosticReads += 1; throw probeError; }
      return readHead();
    });

    const readOperation = storage.readOperation.bind(storage);
    const operationRead = vi.spyOn(storage, "readOperation").mockImplementation((operationId) => {
      if (dependencyFailed && probe === "operation") { diagnosticReads += 1; throw probeError; }
      return readOperation(operationId);
    });

    const readJournal = storage.queryInventoryEventsByResourceKeys.bind(storage);
    const journal = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation((query) => {
      if (dependencyFailed && probe === "journal") { diagnosticReads += 1; throw probeError; }
      return readJournal(query);
    });
    const dependency = vi.spyOn(storage, "readSegmentedTransfer").mockImplementation(() => {
      dependencyFailed = true;
      throw planningError;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(inventory.transfers.prepare(packageOwnerPrepare())).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); head.mockRestore(); operationRead.mockRestore(); journal.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("package-owner-prepare")).toBeUndefined();
  });

  /** Both storage routes retain the first authored measured-revision choice across every retry. */
  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("freezes measured Prepare revision selection (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    /** Retain both real stock revisions and the completed operation across reopen. */
    const storage = createInMemoryInventoryDurableStorage();
    /** Exercise canonical publication and the native capability on the same backing adapter. */
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    /** Use the current catalogue and public commands to create each supported revision choice. */
    const inventory = createTestInventory(route);
    await inventory.stock.receive({
      /** Supply the active item revision selected by an omitted Prepare revision. */
      operationId: "measured-active-stock",
      /** The supply exists before either Prepare. */
      occurredAtEpochMs: time0,
      /** Both revisions share a physical source but remain separate stock rows. */
      to: loosePosition("measured-source"),
      /** Leave ordinary stock beside the prepared piece. */
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.receive({
      /** Supply the distinct non-active revision through the public receipt API. */
      operationId: "measured-exact-stock",
      /** Exact-revision supply also predates preparation. */
      occurredAtEpochMs: time0,
      /** The caller selects the retained definition independently of the active pointer. */
      itemRevisionId: "item-a-v1",
      /** Keep physical placement equal so revision choice is the meaningful difference. */
      to: loosePosition("measured-source"),
      /** Supply a real piece for a later fresh exact-revision Prepare. */
      amount: stockAmount("1", "piece"),
    });
    /** A measured amount does not fix an immutable package owner. */
    const line = {
      /** Stable identity shared by every retry of the first Prepare. */
      lineId: "measured",
      /** The exact stock revision is selected separately from this physical key. */
      from: loosePosition("measured-source"),
      /** One piece leaves one active-revision piece uncommitted. */
      amount: stockAmount("1", "piece"),
    };
    /** Reuse the exact first-attempt payload while varying only deliberate conflicting selectors. */
    const command = {
      /** Freeze one authored default-or-exact selection under this identity. */
      operationId: "measured-prepare",
      /** Preparation occurs after both real receipts. */
      occurredAtEpochMs: time1,
      /** Keep retry checks on the original transfer lifecycle. */
      transferId: "MEASURED",
      /** Both attempts retain the same eventual transit placement. */
      transitPlacementNodeId: "measured-transit",
      /** Both attempts retain the same physical destination. */
      destinationPlacementNodeId: "measured-destination",
      /** An explicit active revision and an omitted selector are authored choices. */
      lines: [{ ...line, ...(explicitFirst ? {
        /** First-attempt exact selection happens to match the active revision. */
        itemRevisionId: "item-a-v2",
      } : {}) }],
    };
    /** Observe actual publication before Completed compacts the native repair plan. */
    const nativeCommit = vi.spyOn(storage, "commitSegmentedStockEvent");
    /** Observe canonical admission independently of native stock publication. */
    const canonicalBegin = vi.spyOn(storage, "begin");
    /** Keep the committed result for exact replay and stock-partition comparisons. */
    const first = await inventory.transfers.prepare(command);
    try {
      if (canonical) {
        expect(nativeCommit).not.toHaveBeenCalled();
        expect(canonicalBegin.mock.calls.map(/** Compare the admitted operation identities. */ ([input]) => input.operationId)).toEqual([command.operationId]);
      } else {
        /** Inspect the actual native publication result before the repair plan is compacted. */
        const accepted = nativeCommit.mock.results[0];
        if (accepted?.type !== "return") throw new Error("Measured Prepare did not return a native publication.");
        expect(await accepted.value).toMatchObject({
          /** Native acceptance returns the same committed event as the public command. */
          event: first.event,
          /** The first publication is a new commit, not retained replay. */
          replayed: false,
        });
        expect(canonicalBegin).not.toHaveBeenCalled();
      }
    } finally {
      nativeCommit.mockRestore();
      canonicalBegin.mockRestore();
    }
    expect(first.transfer.lines[0]?.sourcePosition).toEqual({
      ...line.from,
      /** The unchanged catalogue resolves either first-attempt choice to this stock row. */
      itemRevisionId: "item-a-v2",
    });
    expect(first.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    /** Conflicting retries must preserve the completed operation accepted by the first Prepare. */
    const retained = await storage.readOperation(command.operationId);
    expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
    /** Retry and conflict checks must not publish another stock revision. */
    const head = storage.readSegmentedStockHead();
    /** Keep the full prepared and ordinary row set for comparison after every retry. */
    const positions = await inventory.read.positions({
      /** Include both real revisions of the selected item. */
      itemId: "item-a"
    });
    expect(positions).toHaveLength(3);
    expect(positions.map(
      /** Check the entire committed partition before it becomes the replay baseline. */
      (row) => [row.key, row.measurements.primary.quantity],
    )).toEqual(expect.arrayContaining([
      [{ ...line.from, itemRevisionId: "item-a-v2" }, parseQuantity("1", "piece")],
      [{ ...line.from, itemRevisionId: "item-a-v2", transferId: command.transferId }, parseQuantity("1", "piece")],
      [{ ...line.from, itemRevisionId: "item-a-v1" }, parseQuantity("1", "piece")],
    ]));
    /** Reopening must preserve the authored choice without resolving the current catalogue again. */
    const reopened = createTestInventory(route);
    /** Completed retries must use their retained intent without fetching current definitions. */
    const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(
      () => { throw new Error("Measured Prepare retry read current catalogue definitions."); });
    /** Current catalogue discovery must also remain unnecessary during replay or conflict rejection. */
    const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
      () => { throw new Error("Measured Prepare retry queried catalogue buckets."); });
    /** Preserve the real canonical result reader while the native route forbids whole-world reads. */
    const readWorld = storage.readWorld.bind(storage);
    /** Observe the allowed canonical replay read and reject any native whole-world fallback. */
    const world = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      if (!canonical) throw new Error("Native measured Prepare retry requested a whole world.");
      return readWorld();
    });
    try {
      expect(await reopened.transfers.prepare(command)).toEqual({
        ...first,
        /** Completed replay returns the original result with only its replay indicator changed. */
        replayed: true
      });
      expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
      world.mockClear();
      await expect(reopened.transfers.prepare({
        ...command,
        /** Changing between active selection and exact selection changes the retained intent. */
        lines: [{ ...line, ...(explicitFirst ? {} : {
          /** Equal current resolution does not replace the original authored selector. */
          itemRevisionId: "item-a-v2",
        }) }],
      })).rejects.toThrow("changed intent");
      await expect(reopened.transfers.prepare({
        ...command,
        /** Naming another real revision also conflicts with the original intent. */
        lines: [{ ...line,
          /** This revision has real supply but was not selected by the original Prepare. */
          itemRevisionId: "item-a-v1",
        }],
      })).rejects.toThrow("changed intent");
      expect(world).not.toHaveBeenCalled();
      expect(definitions).not.toHaveBeenCalled();
      expect(buckets).not.toHaveBeenCalled();
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
    } finally {
      definitions.mockRestore();
      buckets.mockRestore();
      world.mockRestore();
    }
    expect(await inventory.read.positions({
      /** Compare the same complete item partition retained before reopening. */
      itemId: "item-a"
    })).toEqual(positions);
    /** A fresh identity can deliberately select the separately supplied non-active revision. */
    const exact = await inventory.transfers.prepare({
      ...command,
      /** A fresh operation may select a different exact revision. */
      operationId: "measured-non-active-prepare",
      /** Use an independent lifecycle instead of changing the retained one. */
      transferId: "MEASURED-NON-ACTIVE",
      /** The exact non-active row was supplied by the earlier public receipt. */
      lines: [{ ...line,
        /** Explicit selection remains available even while item-a-v2 is active. */
        itemRevisionId: "item-a-v1",
      }],
    });
    expect(exact.replayed).toBe(false);
    expect(exact.transfer.lines[0]?.sourcePosition).toEqual({
      ...line.from,
      /** Fresh explicit selection consumes the retained non-active revision. */
      itemRevisionId: "item-a-v1",
    });
    expect(exact.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    expect(storage.readSegmentedStockHead().worldRevision).toBe(head.worldRevision + 1);
  });

  /** Equivalent authored source packaging must share the retained public Prepare intent on both routes. */
  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays equivalent source packaging in transfer prepare (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    const storage = createInMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    const packagingRevisionId = "item-a-box-24-v1";
    const omitted = loosePosition("package-source");
    const explicit = loosePosition("package-source", { packagingRevisionId });
    await inventory.stock.receive({
      operationId: "package-transfer-seed", occurredAtEpochMs: time0,
      to: explicit, amount: packageAmount(2, packagingRevisionId),
    });
    /** Keep the exact typed line available to the original command and both retry variants. */
    const line = {
      /** Stable line identity within the transfer. */
      lineId: "package",
      /** The amount can supply the omitted package identity. */
      from: explicitFirst ? explicit : omitted,
      /** Exact package revision and count, independent of source spelling. */
      amount: packageAmount(1, packagingRevisionId),
    };
    const command = {
      /** One public Prepare identity shared by redundant package spellings. */
      operationId: "package-transfer-prepare",
      /** Physical time the package is assigned to the transfer. */
      occurredAtEpochMs: time1,
      /** Stable transfer lifecycle whose retained state must replay unchanged. */
      transferId: "PACKAGE-TRANSFER",
      /** Real transit placement retained by the original command. */
      transitPlacementNodeId: "package-transit",
      /** Real destination placement retained by the original command. */
      destinationPlacementNodeId: "package-destination",
      /** One intact package is selected from the two stocked packages. */
      lines: [line],
    };
    const first = await inventory.transfers.prepare(command);
    expect(first.transfer.status).toBe(InventoryTransferStatus.Prepared);
    expect(first.transfer.lines).toHaveLength(1);
    expect(first.transfer.lines[0]?.sourcePosition).toEqual({ ...explicit, itemRevisionId: "item-a-v2" });
    expect(first.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
    const retained = await storage.readOperation(command.operationId);
    expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
    const head = storage.readSegmentedStockHead();
    const positions = await inventory.read.positions({ itemId: "item-a" });
    expect(positions).toHaveLength(2);
    expect(positions.map((row) => [row.key, row.measurements.primary.quantity])).toEqual(expect.arrayContaining([
      [{ ...explicit, itemRevisionId: "item-a-v2" }, parseQuantity("24", "piece")],
      [{ ...explicit, itemRevisionId: "item-a-v2", transferId: command.transferId }, parseQuantity("24", "piece")],
    ]));
    const reopened = createTestInventory(route);
    const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => { throw new Error("Completed Prepare read current catalogue definitions."); });
    const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => { throw new Error("Completed Prepare queried catalogue buckets."); });
    /** Canonical replay acquires its completed result from the world after matching retained intent. */
    const readWorld = storage.readWorld.bind(storage);
    const world = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      if (!canonical) throw new Error("Native completed Prepare requested a complete world.");
      return readWorld();
    });
    try {
      expect(await reopened.transfers.prepare({
        ...command,
        /** Only the redundant source declaration changes; the package amount still fixes the same identity. */
        lines: [{ ...line, from: explicitFirst ? omitted : explicit }],
      })).toEqual({ ...first, replayed: true });
      expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
      world.mockClear();
      await expect(reopened.transfers.prepare({
        ...command,
        /** A different retained package definition is a real conflict, not an equivalent spelling. */
        lines: [{ ...line, from: loosePosition("package-source", { packagingRevisionId: "item-a-box-20-v1" }) }],
      })).rejects.toThrow(/changed intent|packaging revision/i);
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(definitions).not.toHaveBeenCalled();
      expect(buckets).not.toHaveBeenCalled();
      /** The conflicting retry must reject before acquiring even the canonical result world. */
      expect(world).not.toHaveBeenCalled();
    } finally {
      definitions.mockRestore(); buckets.mockRestore(); world.mockRestore();
    }
    expect(await reopened.transfers.find({ transferId: command.transferId })).toEqual(first.transfer);
    expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(positions);
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays equivalent package-owned item revisions in Prepare (canonical=%s, explicit first=%s)",
    /** Fresh mismatches reject; both equivalent replay spellings retain exact receipt and stock. */
    async (canonical, explicitFirst) => {
      const storage = createInMemoryInventoryDurableStorage();
      const route = canonical ? canonicalForwardingStorage(storage) : storage;
      const inventory = createTestInventory(route);
      await receivePackageOwnerStock(inventory);
      const before = storage.readSegmentedStockHead();
      const initialPositions = await inventory.read.positions({ itemId: "item-a" });
      await expect(inventory.transfers.prepare({
        ...packageOwnerPrepare("item-a-v1"),
        /** A fresh wrong-owner request must not create an operation or transfer. */
        operationId: "wrong-package-owner-new", transferId: "WRONG-PACKAGE-OWNER",
      })).rejects.toThrow("item revision differs from exact package revision");
      expect(await storage.readOperation("wrong-package-owner-new")).toBeUndefined();
      expect(await inventory.transfers.find({ transferId: "WRONG-PACKAGE-OWNER" })).toBeUndefined();
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(initialPositions);
      expect(storage.readSegmentedStockHead()).toEqual(before);
      const command = packageOwnerPrepare(explicitFirst ? "item-a-v2" : undefined);
      const first = await inventory.transfers.prepare(command);
      expect(first.replayed).toBe(false);
      expect(first.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(first.transfer.lines).toHaveLength(1);
      expect(first.transfer.lines[0]?.sourcePosition).toEqual({
        itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "revision-source", packagingRevisionId: "item-a-box-24-v1",
      });
      expect(first.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
      const retained = await storage.readOperation(command.operationId);
      expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
      const accepted = storage.readSegmentedStockHead();
      expect(accepted).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
      const positions = await inventory.read.positions({ itemId: "item-a" });
      expect(positions).toHaveLength(2);
      expect(positions.map(
        /** Both complete stock partitions retain exactly one physical package. */
        ({ key, measurements }) => ({ key, quantity: measurements.primary.quantity }))).toEqual(expect.arrayContaining([
        { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "revision-source", packagingRevisionId: "item-a-box-24-v1" }, quantity: parseQuantity("24", "piece") },
        { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "revision-source", packagingRevisionId: "item-a-box-24-v1", transferId: command.transferId }, quantity: parseQuantity("24", "piece") },
      ]));
      const reopened = createTestInventory(route);
      const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(
        /** Completed replay resolves the package owner from the retained Prepare event. */
        () => { throw new Error("Package-owner replay read current catalogue definitions."); });
      const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
        /** No package-owner discovery is needed after the original intent has been retained. */
        () => { throw new Error("Package-owner replay queried catalogue buckets."); });
      const readWorld = storage.readWorld.bind(storage);
      const world = vi.spyOn(storage, "readWorld").mockImplementation(
        /** Canonical replay reads its completed result once; native replay stays world-free. */
        async () => {
          if (!canonical) throw new Error("Native package-owner replay requested a world.");
          return readWorld();
        });
      try {
        expect(await reopened.transfers.prepare(packageOwnerPrepare(explicitFirst ? undefined : "item-a-v2")))
          .toEqual({ ...first, replayed: true });
        expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
        world.mockClear();
        await expect(reopened.transfers.prepare(packageOwnerPrepare("item-a-v1"))).rejects.toThrow("changed intent");
        expect(world).not.toHaveBeenCalled();
        expect(definitions).not.toHaveBeenCalled();
        expect(buckets).not.toHaveBeenCalled();
        expect(await storage.readOperation(command.operationId)).toEqual(retained);
        expect(storage.readSegmentedStockHead()).toEqual(accepted);
      } finally {
        definitions.mockRestore(); buckets.mockRestore(); world.mockRestore();
      }
      expect(await reopened.transfers.find({ transferId: command.transferId })).toEqual(first.transfer);
      expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(positions);
      expect(storage.readSegmentedStockHead()).toEqual(accepted);
    });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("validates package-owned item revisions before resuming Applying Prepare (canonical=%s, explicit first=%s)",
    /** A conflicting retry leaves the frozen operation untouched before an equivalent retry finishes it once. */
    async (canonical, explicitFirst) => {
      /** Interrupt the first real Prepare after Begin, then permit a valid retry to resume it. */
      let interrupted = false;
      const storage = createInMemoryInventoryDurableStorage({
        /** Keep the real frozen plan while preventing stock publication on the initial call. */
        failpoint: (point) => {
          if (!interrupted && point.operationId === "package-owner-prepare" &&
              point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
            interrupted = true;
            throw new Error("Interrupted package-owner Prepare.");
          }
        },
      });
      const route = canonical ? canonicalForwardingStorage(storage) : storage;
      const inventory = createTestInventory(route);
      await receivePackageOwnerStock(inventory);
      const before = storage.readSegmentedStockHead();
      const beforeRows = await inventory.read.positions({ itemId: "item-a" });
      const command = packageOwnerPrepare(explicitFirst ? "item-a-v2" : undefined);
      await expect(inventory.transfers.prepare(command)).rejects.toThrow("Interrupted package-owner Prepare.");
      const pending = await storage.readOperation(command.operationId);
      if (pending === undefined) throw new Error("Expected the publicly frozen Prepare operation.");
      expect(pending.state).toBe(InventoryDurableOperationState.Applying);
      const frozenEvent = pending.event ?? pending.plan?.event ?? pending.segmentedPlan?.event;
      if (frozenEvent === undefined) throw new Error("Expected retained Prepare event evidence.");
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
      const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(
        /** Repair uses the frozen package owner instead of current catalogue definitions. */
        () => { throw new Error("Applying package-owner retry queried current definitions."); });
      const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
        /** Retained plan repair needs no catalogue bucket discovery. */
        () => { throw new Error("Applying package-owner retry queried catalogue buckets."); });
      const readWorld = storage.readWorld.bind(storage);
      const world = vi.spyOn(storage, "readWorld").mockImplementation(
        /** Only canonical successful repair acquires a result world. */
        async () => {
          if (!canonical) throw new Error("Native Applying package-owner retry requested a world.");
          return readWorld();
        });
      try {
        await expect(inventory.transfers.prepare(packageOwnerPrepare("item-a-v1"))).rejects.toThrow("changed intent");
        expect(await storage.readOperation(command.operationId)).toEqual(pending);
        expect(storage.readSegmentedStockHead()).toEqual(before);
        expect(storage.readPositionSegment().positionsByItemRevision("item-a-v2")).toEqual(beforeRows);
        expect(storage.readSegmentedTransfer(command.transferId)).toBeUndefined();
        expect(world).not.toHaveBeenCalled();
        const repaired = await inventory.transfers.prepare(packageOwnerPrepare(explicitFirst ? undefined : "item-a-v2"));
        expect(repaired.replayed).toBe(true);
        expect(repaired.receipt).toEqual(pending.receipt);
        expect(repaired.event).toEqual(frozenEvent);
        expect(repaired.transfer.status).toBe(InventoryTransferStatus.Prepared);
        expect(repaired.transfer.lines[0]?.sourcePosition.itemRevisionId).toBe("item-a-v2");
        expect(repaired.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
        expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
        expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
        expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
        expect(definitions).not.toHaveBeenCalled();
        expect(buckets).not.toHaveBeenCalled();
      } finally {
        definitions.mockRestore(); buckets.mockRestore(); world.mockRestore();
      }
      /** Repair must publish both package partitions, beyond returning a completed transfer receipt. */
      const repairedRows = storage.readPositionSegment().positionsByItemRevision("item-a-v2");
      expect(repairedRows).toHaveLength(2);
      expect(repairedRows.map(({ key, measurements }) => [key, measurements.primary.quantity])).toEqual(expect.arrayContaining([
        [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "revision-source", packagingRevisionId: "item-a-box-24-v1" }, parseQuantity("24", "piece")],
        [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "revision-source", packagingRevisionId: "item-a-box-24-v1", transferId: command.transferId }, parseQuantity("24", "piece")],
      ]));
    });

  it.each([false, true].flatMap(
    /** Race one real public Prepare against an equivalent or conflicting outer request. */
    (canonical) => [false, true].map((conflicting) => ({ canonical, conflicting }))))(
    "checks package-owned revisions after a competing public Prepare (canonical=$canonical, conflicting=$conflicting)",
    /** An asynchronous read can return prior absence after the matching operation genuinely publishes. */
    async ({ canonical, conflicting }) => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      await receivePackageOwnerStock(inventory);
      const before = storage.readSegmentedStockHead();
      const command = packageOwnerPrepare();
      /** Native replay must consume the real peer receipt without canonical world materialization. */
      const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockImplementation(() => {
        throw new Error("Native competing Prepare must not read the world.");
      });
      const readOperation = storage.readOperation.bind(storage);
      /** Arm one peer publication before the outer absent-operation read returns. */
      let competingPublications = 0;
      /** Actual public peer receipts and states, never fabricated conflict results. */
      const publications: {
        /** Result returned by the completed public competing Prepare. */
        readonly result: Awaited<ReturnType<typeof inventory.transfers.prepare>>;
        /** Durable operation state that the outer call must leave unchanged. */
        readonly operation: Awaited<ReturnType<typeof storage.readOperation>>;
        /** Exact shared head after the one real peer publication. */
        readonly head: ReturnType<typeof storage.readSegmentedStockHead>;
        /** All physical rows after the peer prepared one package. */
        readonly rows: Awaited<ReturnType<typeof inventory.read.positions>>;
      }[] = [];
      const read = vi.spyOn(storage, "readOperation").mockImplementation(
        /** Preserve the real read result while a valid competing caller wins before this await completes. */
        async (operationId) => {
          const retained = await readOperation(operationId);
          if (operationId === command.operationId && competingPublications === 0) {
            competingPublications += 1;
            const result = await inventory.transfers.prepare(command);
            publications.push({
              result, operation: await readOperation(operationId), head: storage.readSegmentedStockHead(),
              rows: await inventory.read.positions({ itemId: "item-a" }),
            });
          }
          return retained;
        });
      try {
        const result = inventory.transfers.prepare(packageOwnerPrepare(conflicting ? "item-a-v1" : "item-a-v2"));
        if (conflicting) await expect(result).rejects.toThrow("changed intent");
        const replayed = conflicting ? undefined : await result;
        const peer = publications[0];
        if (peer === undefined || peer.operation === undefined) {
          throw new Error("Expected one complete public competing Prepare publication.");
        }
        if (!conflicting) expect(replayed).toEqual({ ...peer.result, replayed: true });
        if (world !== undefined) expect(world).not.toHaveBeenCalled();
        expect(competingPublications).toBe(1);
        expect(publications).toHaveLength(1);
        expect(peer.result.replayed).toBe(false);
        expect(peer.operation.state).toBe(InventoryDurableOperationState.Completed);
        expect(peer.head).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
        expect(await readOperation(command.operationId)).toEqual(peer.operation);
        expect(storage.readSegmentedStockHead()).toEqual(peer.head);
        expect(await inventory.transfers.find({ transferId: command.transferId })).toEqual(peer.result.transfer);
        expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(peer.rows);
      } finally {
        read.mockRestore(); world?.mockRestore();
      }
    });

  /** Fresh package-owner validation precedes the native publication race, while equivalent callers replay its actual winner. */
  it("validates package owners before replaying the real native Prepare winner", async () => {
    /** Retain real catalogue, stock and operation state behind the native public facade. */
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receivePackageOwnerStock(inventory);
    /** One peer publication must be the only stock and record-sequence advance. */
    const before = storage.readSegmentedStockHead();
    /** Delegate every publication to the actual native implementation. */
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    /** Arm the peer only when a correctly planned Prepare reaches native publication. */
    let racing = false;
    /** Count genuine retained native results rather than manufacturing replay responses. */
    let retainedCommits = 0;
    /** Keep the actual peer event and receipt as the equivalent caller's oracle. */
    const peers: Awaited<ReturnType<typeof inventory.transfers.prepare>>[] = [];
    /** The peer uses the same conforming adapter and immutable public input. */
    const publication = vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(async (input) => {
      if (input.operationId === "package-owner-prepare" && !racing) {
        racing = true;
        peers.push(await inventory.transfers.prepare(packageOwnerPrepare()));
      }
      const result = await commit(input);
      if (input.operationId === "package-owner-prepare" && result?.replayed) retainedCommits += 1;
      return result;
    });
    try {
      /** A conflicting immutable package owner fails in the existing constructor before this race can occur. */
      await expect(inventory.transfers.prepare(packageOwnerPrepare("item-a-v1"))).rejects.toThrow("differs from exact package revision");
      expect(publication).not.toHaveBeenCalled();
      expect(peers).toHaveLength(0);
      expect(await storage.readOperation("package-owner-prepare")).toBeUndefined();
      expect(storage.readSegmentedStockHead()).toEqual(before);
      /** An explicit matching owner legitimately reaches native commit and replays the concurrent winner. */
      const result = await inventory.transfers.prepare(packageOwnerPrepare("item-a-v2"));
      expect(peers).toHaveLength(1);
      expect(publication).toHaveBeenCalledTimes(2);
      expect(retainedCommits).toBe(1);
      expect(result).toEqual({ ...peers[0], replayed: true });
      expect(peers[0]?.replayed).toBe(false);
      expect((await storage.readOperation("package-owner-prepare"))?.state).toBe(InventoryDurableOperationState.Completed);
      expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    } finally {
      publication.mockRestore();
    }
  });

  it("replays the real canonical Begin winner with an equivalent package-owned item revision",
    /** A valid peer can publish after planning but before Begin returns its retained operation result. */
    async () => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonicalForwardingStorage(storage));
      await receivePackageOwnerStock(inventory);
      const before = storage.readSegmentedStockHead();
      const begin = storage.begin.bind(storage);
      /** Arm only the outer Begin; the public peer uses the same delegate normally. */
      let racing = false;
      /** Count actual retained Begin results independently of the final replay flag. */
      let retainedBegins = 0;
      /** Keep the real peer's complete result as the equivalent caller's receipt and event oracle. */
      const peers: Awaited<ReturnType<typeof inventory.transfers.prepare>>[] = [];
      const writes = vi.spyOn(storage, "writeEvent");
      const publication = vi.spyOn(storage, "begin").mockImplementation(
        /** The peer publishes normally, then the original delegate returns that exact retained operation. */
        async (input) => {
          if (input.operationId === "package-owner-prepare" && !racing) {
            racing = true;
            peers.push(await inventory.transfers.prepare(packageOwnerPrepare()));
          }
          const result = await begin(input);
          if (input.operationId === "package-owner-prepare" && !result.created) retainedBegins += 1;
          return result;
        });
      try {
        const result = await inventory.transfers.prepare(packageOwnerPrepare("item-a-v2"));
        expect(peers).toHaveLength(1);
        expect(retainedBegins).toBe(1);
        expect(result).toEqual({ ...peers[0], replayed: true });
        expect(writes).toHaveBeenCalledTimes(1);
        expect((await storage.readOperation("package-owner-prepare"))?.state).toBe(InventoryDurableOperationState.Completed);
        expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
      } finally {
        publication.mockRestore(); writes.mockRestore();
      }
    });

  /** Native reads expose complete physical partitions at every publication cut before materialized parity. */
  it("publishes prepare, dispatch and receive with exact partitions and replay", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const source = loosePosition("A", { ownerId: "clinic", custodianId: "source-custodian" });
    /** The unassigned source remainder keeps this complete identity through every transfer cut. */
    const freeSourceKey = {
      /** The physical stock belongs to the fixture's scalar item. */
      itemId: "item-a",
      /** Every partition retains the immutable revision used by the original receipt. */
      itemRevisionId: "item-a-v2",
      /** Free stock never leaves the original source placement. */
      placementNodeId: "A",
      /** Transfer custody changes do not change ownership. */
      ownerId: "clinic",
      /** The free remainder stays with the source custodian. */
      custodianId: "source-custodian",
    };
    await inventory.stock.receive({
      operationId: "native-transfer-seed", occurredAtEpochMs: time0,
      to: source, amount: stockAmount("10", "piece"),
    });
    const before = await storage.readSegmentedStockHead();
    const prepare = {
      /** Stable Prepare identity also used for exact replay. */
      operationId: "native-transfer-prepare",
      /** Physical time the source stock is assigned to this transfer. */
      occurredAtEpochMs: time1,
      /** Lifecycle identity retained through Prepare, Dispatch and Receive. */
      transferId: "NATIVE-T",
      /** Placement partition occupied after Dispatch. */
      transitPlacementNodeId: "TRANSIT",
      /** Placement partition occupied after Receive. */
      destinationPlacementNodeId: "B",
      /** Custodian applied to the received destination partition. */
      destinationCustodianId: "destination-custodian",
      /** Exact source stock assigned to the transfer before it leaves the source. */
      lines: [{
        /** Stable line identity within this transfer. */
        lineId: "stock",
        /** Source placement, owner and custodian retained by the prepared partition. */
        from: source,
        /** Six of the ten source pieces enter the transfer. */
        amount: stockAmount("6", "piece"),
      }],
    };
    const receive = {
      /** Stable receipt identity reused by the exact retry. */
      operationId: "native-transfer-receive",
      /** Arrival time after Dispatch. */
      occurredAtEpochMs: time3,
      /** Prepared lifecycle whose complete remaining partition is received. */
      transferId: "NATIVE-T",
    };
    /** Public selected reads remain under the same no-materialization trap as lifecycle mutation. */
    const at = (placementNodeId: string) =>
      inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: [placementNodeId] }));
    /** Every lifecycle cut must contain only its complete expected item partition, at any placement. */
    const expectItemPartition = async (expected: readonly (readonly [InventoryStockPositionKey, string])[]) => {
      /** The native position owner can inspect all item rows without materializing the whole world. */
      const rows = await storage.readPositionSegment().queryPositions({ itemId: "item-a" });
      expect(rows).toHaveLength(expected.length);
      expect(rows?.map(
        /** Complete keys reveal unexpected assignments, revisions or placements as well as quantities. */
        (row) => [row.key, row.measurements.primary.quantity],
      )).toEqual(expect.arrayContaining(expected.map(
        /** Parse each expected physical amount through the ordinary quantity representation. */
        ([key, quantity]) => [key, parseQuantity(quantity, "piece")],
      )));
    };
    /** Setup has already established the published catalogue before the native-path assertion. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Ordinary transfer lifecycle requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare(prepare);
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(prepared.event.kind).toBe(InventoryEventKind.Reclassification);
      expect(prepared.event.transferLifecycle?.action).toBe("prepare");
      expect(prepared.event.stockEffects).toHaveLength(2);
      const sourceRows = await at("A");
      expect(sourceRows).toHaveLength(2);
      /** The unassigned partition is independent of the six pieces frozen for transfer. */
      const freeSource = sourceRows.find(
        /** Select only stock that remains outside this transfer. */
        (row) => row.key.transferId === undefined,
      );
      /** The prepared partition retains the full source identity plus its transfer binding. */
      const assignedSource = sourceRows.find(
        /** Select the exact lifecycle assignment rather than another prepared transfer. */
        (row) => row.key.transferId === "NATIVE-T",
      );
      expect(freeSource?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      expect(freeSource?.key).toEqual(freeSourceKey);
      expect(assignedSource?.key).toEqual({
        ...freeSourceKey,
        /** Prepare binds only this partition to the transfer while it remains at the source. */
        transferId: "NATIVE-T",
      });
      expect(assignedSource?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      // Prepare changes ownership at A; neither later destination receives an early physical credit.
      expect(await at("TRANSIT")).toEqual([]);
      expect(await at("B")).toEqual([]);
      await expectItemPartition([
        [freeSourceKey, "4"],
        [{ ...freeSourceKey, transferId: "NATIVE-T" }, "6"],
      ]);
      const afterPrepare = await storage.readSegmentedStockHead();
      expect(afterPrepare.worldRevision).toBe(before.worldRevision + 1);
      const replayedPrepare = await inventory.transfers.prepare(prepare);
      expect(replayedPrepare.replayed).toBe(true);
      expect(replayedPrepare.receipt).toEqual(prepared.receipt);
      expect(replayedPrepare.event).toEqual(prepared.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterPrepare);

      const dispatched = await inventory.transfers.dispatch({
        /** Durable identity of this transfer's exact Dispatch and its retries. */
        operationId: "native-transfer-dispatch",
        /** Physical departure follows Prepare and precedes receipt. */
        occurredAtEpochMs: time2,
        /** Advance the same retained prepared transfer. */
        transferId: "NATIVE-T",
        /** Change transit custody while preserving the stock's owner. */
        carrierCustodianId: "carrier",
      });
      expect(dispatched.transfer.status).toBe(InventoryTransferStatus.InTransit);
      expect(dispatched.event.kind).toBe(InventoryEventKind.Transfer);
      expect(dispatched.event.stockEffects).toHaveLength(2);
      expect(await inventory.transfers.find({ transferId: "NATIVE-T" })).toEqual(dispatched.transfer);
      const transitRows = await at("TRANSIT");
      expect(transitRows).toHaveLength(1);
      expect(transitRows[0]?.key).toEqual({
        ...freeSourceKey,
        /** Dispatch moves the assigned stock into the declared transit placement. */
        placementNodeId: "TRANSIT",
        /** The carrier takes custody while item, revision and owner stay fixed. */
        custodianId: "carrier",
        /** The physical transit partition remains assigned to its lifecycle. */
        transferId: "NATIVE-T",
      });
      expect(transitRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      const sourceAfterDispatch = await at("A");
      expect(sourceAfterDispatch).toHaveLength(1);
      expect(sourceAfterDispatch[0]?.key.transferId).toBeUndefined();
      expect(sourceAfterDispatch[0]?.key).toEqual(freeSourceKey);
      expect(sourceAfterDispatch[0]?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      // Dispatch credits transit; the destination remains empty until receive publishes.
      expect(await at("B")).toEqual([]);
      await expectItemPartition([
        [freeSourceKey, "4"],
        [{ ...freeSourceKey, placementNodeId: "TRANSIT", custodianId: "carrier", transferId: "NATIVE-T" }, "6"],
      ]);
      expect((await storage.readSegmentedStockHead()).worldRevision).toBe(before.worldRevision + 2);

      const received = await inventory.transfers.receive(receive);
      expect(received.transfer.status).toBe(InventoryTransferStatus.Received);
      expect(received.transfer.lines[0]?.receivedMeasurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      expect(received.event.transferLifecycle?.action).toBe("receive");
      expect(received.event.stockEffects).toHaveLength(2);
      expect(await inventory.transfers.find({ transferId: "NATIVE-T" })).toEqual(received.transfer);
      expect(await at("TRANSIT")).toEqual([]);
      const destination = await at("B");
      expect(destination).toHaveLength(1);
      expect(destination[0]?.key).toEqual({
        ...freeSourceKey,
        /** Receive credits the declared destination and clears transfer assignment. */
        placementNodeId: "B",
        /** The received stock belongs to the destination custodian. */
        custodianId: "destination-custodian",
      });
      expect(destination[0]?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      expect(destination[0]?.key.transferId).toBeUndefined();
      const remaining = await at("A");
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.key.transferId).toBeUndefined();
      expect(remaining[0]?.key).toEqual(freeSourceKey);
      expect(remaining[0]?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      await expectItemPartition([
        [freeSourceKey, "4"],
        [{ ...freeSourceKey, placementNodeId: "B", custodianId: "destination-custodian" }, "6"],
      ]);
      const afterReceive = await storage.readSegmentedStockHead();
      expect(afterReceive.worldRevision).toBe(before.worldRevision + 3);
      expect(afterReceive.recordSequence).toBe(before.recordSequence + 3);
      const replayed = await inventory.transfers.receive(receive);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(received.receipt);
      expect(replayed.event).toEqual(received.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterReceive);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    const world = await storage.readWorld();
    expect(world.projection.transfers["NATIVE-T"]?.status).toBe(InventoryTransferStatus.Received);
    /** Journal materialization must retain only the exact free source and received destination partitions. */
    const materializedPositions = Object.values(world.projection.positions);
    expect(materializedPositions).toHaveLength(2);
    expect(materializedPositions.map(
      /** Compare every complete identity and quantity, so leftover transit stock cannot hide. */
      (row) => [row.key, row.measurements.primary.quantity])).toEqual(expect.arrayContaining([
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A", ownerId: "clinic", custodianId: "source-custodian" }, parseQuantity("4", "piece")],
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B", ownerId: "clinic", custodianId: "destination-custodian" }, parseQuantity("6", "piece")],
    ]));
    expect(world.revision).toBe(before.worldRevision + 3);
  });

  it("releases a prepared partition and rejects later dispatch without partial publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "native-release-seed", occurredAtEpochMs: time0,
      to: loosePosition("A"), amount: stockAmount("10", "piece"),
    });
    const before = await storage.readSegmentedStockHead();
    const release = {
      /** Stable Release identity reused by the exact retry. */
      operationId: "native-release",
      /** Time the prepared stock returns to its original partition. */
      occurredAtEpochMs: time2,
      /** Prepared lifecycle cancelled before Dispatch. */
      transferId: "NATIVE-REL",
    };
    /** All lifecycle mutations and selected observations must avoid complete-world reads. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Ordinary transfer release requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare({
        operationId: "native-release-prepare", occurredAtEpochMs: time1, transferId: "NATIVE-REL",
        transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "stock", from: loosePosition("A"), amount: stockAmount("6", "piece") }],
      });
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      const released = await inventory.transfers.release(release);
      expect(released.transfer.status).toBe(InventoryTransferStatus.Released);
      expect(released.event.kind).toBe(InventoryEventKind.Reclassification);
      expect(released.event.transferLifecycle?.action).toBe("release");
      expect(released.event.stockEffects).toHaveLength(2);
      expect(released.event.stockEffects.map(
        /** Compare both exact partitions and signed vectors independently of stored stock and replay. */
        ({ position, measurementsDelta }) => ({ position, measurementsDelta }),
      )).toEqual([{
        /** Release consumes only the six pieces assigned to this exact prepared transfer. */
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A", transferId: "NATIVE-REL" },
        /** Remove the full measured amount from the assigned partition. */
        measurementsDelta: scalarInventoryMeasurements("pieces", parseQuantity("-6", "piece")),
      }, {
        /** Restore the same immutable item form to the complete unassigned source key. */
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A" },
        /** Credit exactly the released amount without a residual transfer tag. */
        measurementsDelta: scalarInventoryMeasurements("pieces", parseQuantity("6", "piece")),
      }]);
      expect(await inventory.transfers.find({ transferId: "NATIVE-REL" })).toEqual(released.transfer);
      /** Observe every item row at both Release and rejected Dispatch cuts. */
      const selector = inventoryStockSelector("item-a");
      const sourceRows = await inventory.read.positions(selector);
      expect(sourceRows).toHaveLength(1);
      expect(sourceRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("10", "piece"));
      expect(sourceRows[0]?.key).toEqual({
        /** Release restores the same stable item as the original receipt. */
        itemId: "item-a",
        /** A wrong retained revision must not pass the broad item selector. */
        itemRevisionId: "item-a-v2",
        /** The complete untagged source key excludes shipment and other dimensions. */
        placementNodeId: "A",
      });
      expect(await inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT", "B"] }))).toEqual([]);
      const afterRelease = await storage.readSegmentedStockHead();
      expect(afterRelease.worldRevision).toBe(before.worldRevision + 2);
      expect(afterRelease.recordSequence).toBe(before.recordSequence + 2);
      const replayed = await inventory.transfers.release(release);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(released.receipt);
      expect(replayed.event).toEqual(released.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterRelease);
      await expect(inventory.transfers.dispatch({
        operationId: "native-dispatch-released", occurredAtEpochMs: time3, transferId: "NATIVE-REL",
      })).rejects.toThrow("Only a prepared transfer can be dispatched.");
      expect(await storage.readOperation("native-dispatch-released")).toBeUndefined();
      expect(await storage.readSegmentedStockHead()).toEqual(afterRelease);
      expect(await inventory.transfers.find({ transferId: "NATIVE-REL" })).toEqual(released.transfer);
      expect(await inventory.read.positions(selector)).toEqual(sourceRows);
      expect(await inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT", "B"] }))).toEqual([]);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    const world = await storage.readWorld();
    expect(world.projection.transfers["NATIVE-REL"]?.status).toBe(InventoryTransferStatus.Released);
    expect(world.revision).toBe(before.worldRevision + 2);
  });

  it("protects only the complete pre-event claim component when preparing native stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const affected = loosePosition("A", { lotId: "affected" });
    const selected = loosePosition("A", { lotId: "selected" });
    await inventory.stock.receiveMany({
      operationId: "native-component-seed", occurredAtEpochMs: time0,
      lines: [
        { to: affected, amount: stockAmount("2", "piece") },
        { to: selected, amount: stockAmount("2", "piece") },
      ],
    });
    await inventory.reservations.reserve({
      operationId: "native-component-reserve", reservationId: "affected-claim",
      itemRevisionId: "item-a-v2",
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["A"], lotIds: ["affected"] }),
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "native-component-loss", occurredAtEpochMs: time2,
      from: affected, amount: stockAmount("1", "piece"),
    });
    const reportBefore = await inventory.read.reservationFeasibility();
    expect(reportBefore.groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    const before = await storage.readSegmentedStockHead();
    const prepare = {
      /** Stable Prepare identity for the component unaffected by the existing shortage. */
      operationId: "native-component-prepare",
      /** Command time after the unrelated component loses stock. */
      occurredAtEpochMs: time3,
      /** Lifecycle identity confined to the selected source component. */
      transferId: "DISJOINT-T",
      /** Planned placement partition after Dispatch. */
      transitPlacementNodeId: "TRANSIT",
      /** Planned placement partition after Receive. */
      destinationPlacementNodeId: "B",
      /** Exact stock that must not inherit the unrelated reservation shortage. */
      lines: [{
        /** Stable selected line identity. */
        lineId: "selected",
        /** Source partition outside the short reservation component. */
        from: selected,
        /** Physical quantity assigned only to this transfer. */
        amount: stockAmount("2", "piece"),
      }],
    };
    /** Both accepted and rejected Prepare paths must remain within indexed dependencies. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Transfer Prepare protection requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare(prepare);
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      const accepted = await storage.readSegmentedStockHead();
      expect(accepted.worldRevision).toBe(before.worldRevision + 1);
      expect(accepted.recordSequence).toBe(before.recordSequence + 1);
      const selector = inventoryStockSelector("item-a", { placementNodeIds: ["A"] });
      const positionsBeforeReject = await inventory.read.positions(selector);
      expect(positionsBeforeReject).toHaveLength(2);
      expect(positionsBeforeReject).toEqual(expect.arrayContaining([
        { key: { ...affected, itemRevisionId: "item-a-v2" },
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) },
        { key: { ...selected, itemRevisionId: "item-a-v2", transferId: "DISJOINT-T" },
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")) },
      ]));
      await expect(inventory.transfers.prepare({
        operationId: "native-component-rejected", occurredAtEpochMs: time3,
        transferId: "AFFECTED-T", transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "affected", from: affected, amount: stockAmount("1", "piece") }],
      })).rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously");
      expect(await storage.readSegmentedStockHead()).toEqual(accepted);
      expect(await inventory.read.positions(selector)).toEqual(positionsBeforeReject);
      expect(await inventory.transfers.find({ transferId: "AFFECTED-T" })).toBeUndefined();
      expect(await storage.readOperation("native-component-rejected")).toBeUndefined();
      const replayed = await inventory.transfers.prepare(prepare);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(prepared.receipt);
      expect(replayed.event).toEqual(prepared.event);
      expect(await storage.readSegmentedStockHead()).toEqual(accepted);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    expect(await inventory.read.reservationFeasibility()).toEqual(reportBefore);
  });

  it("keeps disjoint-lot Prepare dependencies inside the local signed pool", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const selected = loosePosition("P0", { lotId: "lot-a" });
    await inventory.stock.receiveMany({
      operationId: "locality-seed", occurredAtEpochMs: time0,
      lines: [
        { to: selected, amount: stockAmount("1", "piece") },
        { to: loosePosition("P0", { lotId: "lot-b" }), amount: stockAmount("1", "piece") },
        { to: loosePosition("P1", { lotId: "lot-b" }), amount: stockAmount("1", "piece") },
      ],
    });
    const claim = await inventory.reservations.reserve({
      operationId: "locality-reserve-b", reservationId: "global-lot-b",
      itemRevisionId: "item-a-v2", selector: inventoryStockSelector("item-a", { lotIds: ["lot-b"] }),
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    expect(claim.reservation.allocations).toEqual([]);
    const lotBSelector = inventoryStockSelector("item-a", { lotIds: ["lot-b"] });
    const claimedStockBefore = await inventory.read.positions(lotBSelector);
    expect(claimedStockBefore).toHaveLength(2);
    const remoteRows = claimedStockBefore.filter(row => row.key.placementNodeId === "P1");
    expect(remoteRows).toHaveLength(1);
    const placement = await storage.readPlacementSegment();
    const remoteAncestry = await placement.ancestry("P1");
    const before = await storage.readSegmentedStockHead();
    /** Reject attempted remote acquisition; permitted pool reads delegate unchanged. */
    let remotePoolAttempts = 0;
    const readPool = storage.readSegmentedStockPool.bind(storage);
    /** Prepare first captures complete direct signed backing for both physical trial and reservation protection. */
    const initialSignedPoolKeys: InventoryStockPositionKey[] = [];
    /** Mark the first acquisition independently of whether its captured result is empty. */
    let captureInitialSignedPool = true;
    const pools = vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(input => {
      const initial = captureInitialSignedPool;
      captureInitialSignedPool = false;
      /** The matcher sees only actual P1 rows and their captured real ancestry. */
      const reachesRemote = remoteRows.some(row =>
        inventoryStockPositionMatchesSelector(row.key, input.selector, () => remoteAncestry));
      if (reachesRemote) {
        remotePoolAttempts += 1;
        throw new Error("Disjoint Prepare requested a remote or revision-global pool: " + JSON.stringify(input.selector));
      }
      const pool = readPool(input);
      if (initial) for (const row of pool.positions) initialSignedPoolKeys.push(row.position.key);
      return pool;
    });
    /** Only the ordinary Prepare operation is inside these read traps. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Disjoint Prepare requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare({
        operationId: "locality-prepare-a", occurredAtEpochMs: time2, transferId: "LOCAL-A-T",
        transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "selected-a", from: selected, amount: stockAmount("1", "piece") }],
      });
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(prepared.event.stockEffects).toHaveLength(2);
      expect(prepared.transfer.lines[0]?.sourcePosition.lotId).toBe("lot-a");
      expect(initialSignedPoolKeys).toEqual([{
        /** The selected source remains part of its direct signed backing pool. */
        ...selected,
        /** The public receipt selected this exact immutable item revision. */
        itemRevisionId: "item-a-v2",
      }, {
        /** Lot B is legitimate local signed backing, while the separate P1 trap excludes remote capacity. */
        ...loosePosition("P0", { lotId: "lot-b" }),
        /** Both local rows belong to the same captured revision pool. */
        itemRevisionId: "item-a-v2",
      }]);
      expect(remotePoolAttempts).toBe(0);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      pools.mockRestore();
      materialization.mockRestore();
    }
    const after = await storage.readSegmentedStockHead();
    expect(after.worldRevision).toBe(before.worldRevision + 1);
    expect(after.recordSequence).toBe(before.recordSequence + 1);
    expect(await inventory.read.positions(lotBSelector)).toEqual(claimedStockBefore);
    expect(await inventory.read.reservation("global-lot-b")).toEqual(claim.reservation);
    const rows = await inventory.read.positions(inventoryStockSelector("item-a", {
      placementNodeIds: ["P0"], lotIds: ["lot-a"],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.transferId).toBe("LOCAL-A-T");
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });
});
