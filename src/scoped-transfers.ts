import { InventoryAmountKind } from "./amounts.js";
import type { InventoryCatalog } from "./catalog.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { replayInventoryOperation, resumeInventoryDurableOperation, type InventoryClock } from "./coordinator.js";
import { inventoryEventIdForOperation } from "./commands.js";
import { inventoryRelatedEventKey } from "./event-query.js";
import {
  assertInventoryEpochMilliseconds, commitInventoryEvent, InventoryTransferLifecycleAction,
  type InventoryCommittedEvent, type InventoryEventDraft,
} from "./events.js";
import {
  InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey,
} from "./keyed-catalog-contract.js";
import type { InventoryDeficitPolicy } from "./projection.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { inventoryStorageSupportsSegmentedReservations } from "./reservation-storage.js";
import { assertInventoryReservationsFeasible, inventoryReservationCompetitionBookForPositions } from "./reservations.js";
import {
  inventoryPublicationHeadsMatch,
  inventoryCatalogKeysForStockLines, inventoryStorageSupportsKeyedCatalog,
  prepareInventoryScopedCatalog, type InventoryKeyedCatalogStorageCapability, type InventoryScopedCatalogContext,
} from "./scoped-catalog-context.js";
import { inventoryStorageSupportsSegmentedMetadata, type InventorySegmentedMetadataStorageCapability } from "./segmented-metadata.js";
import { applyInventoryReservationStockEvent, readInventoryReservationDependencies, type InventoryReservationDependencyStorage } from "./scoped-reservations.js";
import { inventoryStorageSupportsSegmentedStockEventCommit, type InventorySegmentedStockEventCommitCapability } from "./segmented-state.js";
import {
  inventoryStorageSupportsEventQuery, InventoryApplyingOperationConflictError, InventoryWorldRevisionConflictError,
  type InventoryOperationRead, type InventoryDurableOperation, type InventoryDurableStorage, type InventoryOperationReceipt,
} from "./storage.js";
import {
  applyInventoryTransferLifecycleEvent, assertInventoryTransferPrepareRetainedIntent, createInventoryTransferPrepareEvent, createInventoryTransferDispatchEvent, createInventoryTransferReceiveEvent,
  createInventoryTransferReleaseEvent,
  type CreateInventoryTransferDispatchEventInput, type CreateInventoryTransferPrepareEventInput,
  type CreateInventoryTransferReceiveEventInput, type CreateInventoryTransferReleaseEventInput,
  type InventoryTransfer,
} from "./transfers.js";

/** An authored lifecycle request before selecting its catalogue and retained row. */
export type InventoryScopedTransferCommand =
  | {
      /** Prepare partitions exact ordinary source stock under a new transfer identity. */
      readonly action: InventoryTransferLifecycleAction.Prepare;
      /** Original public fields, including explicit versus active item revision selection. */
      readonly input: Omit<CreateInventoryTransferPrepareEventInput, "catalog">;
    }
  | {
      /** Dispatch moves one previously prepared transfer into transit. */
      readonly action: InventoryTransferLifecycleAction.Dispatch;
      /** Original dispatch header, identity and optional carrier custody. */
      readonly input: Omit<CreateInventoryTransferDispatchEventInput, "catalog" | "transfer"> &
        Pick<CreateInventoryTransferPrepareEventInput, "transferId">;
    }
  | {
      /** Receive moves named or all remaining transit quantities to their destination. */
      readonly action: InventoryTransferLifecycleAction.Receive;
      /** Original receipt header, identity and optional exact line quantities. */
      readonly input: Omit<CreateInventoryTransferReceiveEventInput, "catalog" | "transfer"> &
        Pick<CreateInventoryTransferPrepareEventInput, "transferId">;
    }
  | {
      /** Release restores prepared stock before physical dispatch. */
      readonly action: InventoryTransferLifecycleAction.Release;
      /** Original release header and transfer identity. */
      readonly input: Omit<CreateInventoryTransferReleaseEventInput, "catalog" | "transfer"> &
        Pick<CreateInventoryTransferPrepareEventInput, "transferId">;
    };

/** Ordinary transfer coordination without complete-world or complete-catalogue reads. */
export interface CommitInventoryScopedTransferOperationInput {
  /** Durable adapter supplying the existing indexed publication protocol. */
  readonly storage: InventoryDurableStorage;
  /** Complete definitions only when deliberately configuring catalogue genesis. */
  readonly catalog?: InventoryCatalog;
  /** Durable record clock, consulted only after retained replay has been excluded. */
  readonly clock: InventoryClock;
  /** Existing signed-stock policy; transfer lifecycle still requires physical source capacity. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Original authored fingerprint supplied by the shared transfer intent owner. */
  readonly intentFingerprint: string;
  /** Original public action and fields, without derived catalogue or lifecycle state. */
  readonly command: InventoryScopedTransferCommand;
}

/** Original operation evidence together with the currently published transfer row. */
export interface InventoryScopedTransferResult {
  /** Exact durable receipt for the published or replayed operation. */
  readonly receipt: InventoryOperationReceipt;
  /** Immutable lifecycle event retained by the operation. */
  readonly event: InventoryCommittedEvent;
  /** Current transfer truth, which can have advanced beyond the replayed event. */
  readonly transfer: InventoryTransfer;
  /** Whether this operation identity was already retained. */
  readonly replayed: boolean;
}

/** Captured Prepare inputs supplied to the existing shared reservation semantic owners. */
interface InventoryScopedTransferProtectionInput extends InventoryOperationRead {
  /** Indexed claim, stock and metadata readers sharing one accepted publication head. */
  readonly storage: InventoryReservationDependencyStorage;
  /** Extensible catalogue lookup bound to that accepted head. */
  readonly context: InventoryScopedCatalogContext;
  /** Prepared stock partition built by the existing transfer constructor. */
  readonly event: InventoryEventDraft;
  /** Durable admission time used for both active-claim cuts. */
  readonly recordedAtEpochMs: number;
  /** Existing signed-stock policy used by the shared exact stock trial. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Exact current lifecycle row captured at the same head, when this identity already exists. */
  readonly transfer?: InventoryTransfer;
}

/** Existing native commit, catalogue and exact transfer-row reads required by physical completion. */
type InventoryScopedTransferStorage = InventoryDurableStorage & InventoryKeyedCatalogStorageCapability &
  InventorySegmentedStockEventCommitCapability & Pick<InventorySegmentedMetadataStorageCapability, "readSegmentedTransfer">;

/** Detect only the indexed methods consumed by physical transfer completion. */
function inventoryStorageSupportsScopedTransfers(storage: InventoryDurableStorage): storage is InventoryScopedTransferStorage {
  return inventoryStorageSupportsSegmentedStockEventCommit(storage) &&
    inventoryStorageSupportsKeyedCatalog(storage) &&
    typeof Reflect.get(storage, "readSegmentedTransfer") === "function";
}

/** Publish ordinary native transfer actions, or decline before planning when required indexed capabilities are absent. */
export async function commitInventoryScopedTransferOperation(
  input: CommitInventoryScopedTransferOperationInput
): Promise<InventoryScopedTransferResult | undefined> {
  const { storage, command, intentFingerprint } = input;
  const { operationId, transferId } = command.input;
  if (!inventoryStorageSupportsScopedTransfers(storage)) return undefined;

  /** Physical completion needs no claim reader; Prepare binds the real shared protection owners. */
  const protectPrepare = command.action === InventoryTransferLifecycleAction.Prepare &&
    inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage)
    ? /** Run Prepare protection with the captured component and shared stock owners. */
      (protection: Omit<InventoryScopedTransferProtectionInput, "storage" | "deficitPolicy">) =>
        protectScopedInventoryTransferPrepare({ storage, ...protection, deficitPolicy: input.deficitPolicy })
    : undefined;
  if (command.action === InventoryTransferLifecycleAction.Prepare && protectPrepare === undefined) return undefined;

  /** Exact event identity distinguishes new work from a retained kernel fact without a durable receipt. */
  const eventQuery = inventoryStorageSupportsEventQuery(storage) ? storage : undefined;
  /** Return current lifecycle truth without rebuilding the original operation or reading a world. */
  const currentTransfer = async (): Promise<InventoryTransfer> => {
    const transfer = await storage.readSegmentedTransfer(transferId);
    if (transfer === undefined) throw new Error("Inventory transfer '" + transferId + "' is missing after publication.");
    return transfer;
  };
  /** Look up durable or journal-only identity separately from authoritative intent and repair. */
  const readRetained = async (capture?: InventoryOperationRead): Promise<InventoryDurableOperation | undefined | null> => {
    /** A matching receipt can appear while the exact journal lookup observes a peer publication. */
    let retained = await storage.readOperation(operationId, capture);
    if (retained === undefined) {
      // Without exact journal identity lookup, new native work cannot be distinguished from a kernel retry.
      if (eventQuery === undefined) return null;
      const reader = capture?.snapshot?.queryInventoryEventsByResourceKeys ? capture.snapshot : eventQuery;
      const fact = await reader.queryInventoryEventsByResourceKeys!({
        resourceKeys: [inventoryRelatedEventKey(inventoryEventIdForOperation(operationId))], limit: 1,
      });
      if (fact.events.length === 0) return undefined;
      retained = await storage.readOperation(operationId);
      // Only a genuine journal-only fact needs canonical comparison and binding of its first receipt.
      if (retained === undefined) return null;
    }
    return retained;
  };
  /** Repair a found frozen operation; journal-only facts retain their canonical delegation. */
  const replay = async (retained: InventoryDurableOperation | undefined | null): Promise<InventoryScopedTransferResult | null | undefined> => {
    if (retained === undefined || retained === null) return retained;
    if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
    if (command.action === InventoryTransferLifecycleAction.Prepare) assertInventoryTransferPrepareRetainedIntent(
      command.input, retained.event ?? retained.plan?.event ?? retained.segmentedPlan?.event);
    const { receipt, event } = await replayInventoryOperation(storage, retained);
    if (event === undefined) throw new Error("Inventory transfer operation completed without an event.");
    return { receipt, event, transfer: await currentTransfer(), replayed: true };
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const capture: InventoryOperationRead = {};
    const retained = await replay(await readRetained(capture));
    if (retained === null) return undefined;
    if (retained !== undefined) return retained;
    const head = await (capture.snapshot ?? storage).readSegmentedStockHead();
    /** Once storage begins publication, non-conflict failures remain visible for explicit repair. */
    let publicationAttempted = false;
    try {
      const transfer = await (capture.snapshot?.readSegmentedTransfer ? capture.snapshot : storage).readSegmentedTransfer!(transferId);
      const context = await prepareInventoryScopedCatalog({
        ...capture,
        storage,
        ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }),
        keys: inventoryScopedTransferCatalogKeys(command, transfer),
      });
      if (!inventoryPublicationHeadsMatch(head, context.head)) continue;
      const recordedAtEpochMs = input.clock.nowEpochMs();
      assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
      const event = createInventoryScopedTransferEvent(command, context.catalog, transfer);
      if (protectPrepare !== undefined) await protectPrepare({
        ...capture, context, event, recordedAtEpochMs, ...(transfer === undefined ? {} : { transfer }),
      });
      // The native commit compares both captured clocks before admission.
      publicationAttempted = true;
      let needsWorldProjection = false;
      const committed = await storage.commitSegmentedStockEvent({
        ...capture,
        operationId, intentFingerprint, recordedAtEpochMs,
        catalogRoot: head.catalogRoot,
        ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }),
        expectedWorldRevision: head.worldRevision,
        expectedRecordSequence: head.recordSequence,
        deficitPolicy: input.deficitPolicy,
        event,
      }, /** Record only an explicit request for canonical projection. */ () => { needsWorldProjection = true; });
      if (committed !== undefined) return {
        receipt: {
          operationId, eventId: committed.event.eventId,
          recordedAtEpochMs: committed.recordedAtEpochMs, worldRevision: committed.worldRevision,
        },
        event: committed.event, transfer: await currentTransfer(), replayed: committed.replayed,
      };
      if (!inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) continue;
      if (needsWorldProjection) return undefined;
      // An ordinary native transfer must not silently become a whole-world operation after planning.
      throw new Error("Inventory native transfer '" + operationId + "' declined its current publication head.");
    } catch (error) {
      if (error instanceof InventoryApplyingOperationConflictError) {
        await resumeInventoryDurableOperation(storage, error.applyingOperationId);
        continue;
      }
      if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
      if (publicationAttempted) throw error;
      /** An unavailable recovery lookup cannot replace the original planning failure. */
      let retained: InventoryDurableOperation | undefined | null;
      try {
        retained = await readRetained();
      } catch {
        throw error;
      }
      const concurrent = await replay(retained);
      if (concurrent === null) return undefined;
      if (concurrent !== undefined) return concurrent;
      try {
        if (!inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) continue;
      } catch {
        // A failed diagnostic read cannot establish a conflict or replace the transfer planning failure.
        throw error;
      }
      throw error;
    }
  }
  const concurrent = await replay(await readRetained());
  if (concurrent === null) return undefined;
  if (concurrent !== undefined) return concurrent;
  throw new Error("Inventory transfer '" + operationId + "' could not freeze a current revision after 8 attempts.");
}

/** Select authored Prepare choices or exact retained line definitions and explicit receipt packages. */
function inventoryScopedTransferCatalogKeys(
  command: InventoryScopedTransferCommand,
  transfer: InventoryTransfer | undefined
): readonly InventoryCatalogKey[] {
  if (command.action === InventoryTransferLifecycleAction.Prepare) {
    return inventoryCatalogKeysForStockLines(command.input.lines.map(
      /** Preserve explicit revision selection without consulting an active pointer. */
      (line) => ({ position: line.from, amount: line.amount,
        ...(line.itemRevisionId === undefined ? {} : { itemRevisionId: line.itemRevisionId }) })
    ));
  }
  const retained = requireScopedInventoryTransfer(transfer, command.input.transferId);
  /** Every lifecycle constructor validates the exact original source forms. */
  const keys = [...inventoryCatalogKeysForStockLines(retained.lines.map(
    /** Retained revisions authorize historical lines after an active pointer changes. */
    (line) => ({ position: line.sourcePosition, itemRevisionId: line.sourcePosition.itemRevisionId })
  ))];
  if (command.action === InventoryTransferLifecycleAction.Receive) {
    for (const line of command.input.lines ?? []) {
      if (line.amount.kind === InventoryAmountKind.Package) {
        keys.push({ kind: InventoryCatalogRecordKind.PackagingRevision, id: line.amount.packagingRevisionId });
      }
    }
  }
  return keys;
}

/** Use existing transfer event constructors with one captured catalogue and lifecycle row. */
function createInventoryScopedTransferEvent(
  command: InventoryScopedTransferCommand,
  catalog: InventoryCatalogLookup,
  transfer: InventoryTransfer | undefined
): InventoryEventDraft {
  if (command.action === InventoryTransferLifecycleAction.Prepare) {
    return createInventoryTransferPrepareEvent({ ...command.input, catalog });
  }
  const retained = requireScopedInventoryTransfer(transfer, command.input.transferId);
  if (command.action === InventoryTransferLifecycleAction.Dispatch) {
    return createInventoryTransferDispatchEvent({ ...command.input, catalog, transfer: retained });
  }
  if (command.action === InventoryTransferLifecycleAction.Receive) {
    return createInventoryTransferReceiveEvent({ ...command.input, catalog, transfer: retained });
  }
  return createInventoryTransferReleaseEvent({ ...command.input, catalog, transfer: retained });
}

/** A later lifecycle command must name one existing published transfer. */
function requireScopedInventoryTransfer(transfer: InventoryTransfer | undefined, transferId: string): InventoryTransfer {
  if (transfer === undefined) throw new Error("Unknown inventory transfer '" + transferId + "'.");
  return transfer;
}

/** Protect Prepare with the shared pre-event component, exact stock trial and full post-state feasibility. */
async function protectScopedInventoryTransferPrepare(input: InventoryScopedTransferProtectionInput): Promise<void> {
  const { storage, context, event, recordedAtEpochMs, deficitPolicy } = input;
  /** Every original and credited identity needs its real lot and ancestor expiry captured. */
  const initialPositions: InventoryStockPositionKey[] = [];
  /** Only original ordinary source resources seed the protected pre-event claim component. */
  const positions: InventoryStockPositionKey[] = [];
  for (const effect of event.stockEffects) {
    initialPositions.push(effect.position);
    if (effect.measurementsDelta.primary.quantity.amountMinor < 0) positions.push(effect.position);
  }
  const dependencies = await readInventoryReservationDependencies({
    storage, context, ...(input.snapshot && { snapshot: input.snapshot }), state: {}, needsStock: true, initialPositions,
    atEpochMs: recordedAtEpochMs, recordedAtEpochMs,
  });
  const committed = commitInventoryEvent(event, recordedAtEpochMs, context.head.recordSequence + 1);
  /** The lifecycle owner validates physical source capacity before the reservation stock trial. */
  const physical: Record<string, InventoryStockPosition> = {};
  for (const { position } of dependencies.rows) physical[inventoryStockPositionIdentity(position.key)] = position;
  applyInventoryTransferLifecycleEvent(
    input.transfer === undefined ? {} : { [input.transfer.transferId]: input.transfer },
    physical,
    committed
  );
  /** Complete pools can contain disjoint claims; trim them using the actual pre-event resource graph. */
  const book = inventoryReservationCompetitionBookForPositions({
    catalog: context.catalog, projection: dependencies.stock, book: dependencies.book,
    atEpochMs: recordedAtEpochMs, positions,
  });
  /** The shared trial preserves real FIFO starts, ancestry and expiry without constructing a world. */
  const afterStock = applyInventoryReservationStockEvent({
    rows: dependencies.rows, stock: dependencies.stock, event: committed,
    expectedRevision: context.head.worldRevision, nextRevision: context.head.worldRevision + 1,
    deficitPolicy,
  });
  assertInventoryReservationsFeasible({
    catalog: context.catalog, projection: afterStock, book, atEpochMs: recordedAtEpochMs,
  });
}
