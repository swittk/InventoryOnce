import type { InventoryOperationRead } from "./storage.js";
import type { InventoryWorldState } from "./world.js";
import { inventoryCatalogExtensionDigest, assertInventoryCatalogRetainsSnapshot, inventoryCatalogFromSnapshot, inventoryCatalogSnapshot, type InventoryCatalog } from "./catalog.js";
import { createInventoryCatalogDeltaPublicationEvent, type InventoryCommandHeader } from "./commands.js";
import { commitInventoryOperation, replayInventoryOperation, resumeInventoryDurableOperation, type InventoryClock } from "./coordinator.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import { InventoryDeficitPolicy } from "./projection.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import {
  InventoryApplyingOperationConflictError, InventoryWorldRevisionConflictError,
  type InventoryDurableOperation, type InventoryDurableStorage, type InventoryOperationReceipt, type InventorySegmentedStockHead, type InventorySegmentedStockPlanningCapability,
} from "./storage.js";
import {
  InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError,
  type InventoryCatalogDelta, type InventoryCatalogExtension, type InventoryCatalogKeyedReader,
} from "./keyed-catalog-contract.js";
import { prepareInventoryCatalogDelta } from "./keyed-catalog-admission.js";
import { prepareInventoryCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { InMemoryInventoryKeyedCatalogStore } from "./keyed-catalog-store.js";
import { readAfterInventoryFailure } from "./read-after-failure.js";
import { inventoryStorageSupportsKeyedCatalog } from "./scoped-catalog-context.js";
import { inventoryIntentFingerprint, inventoryMetadataFingerprint } from "./canonical.js";

/** Durable catalogue result without an invented or reconstructed inventory world. */
export interface InventoryCatalogPublicationResult {
  /** Receipt retained even when the declaration makes no catalogue change. */
  readonly receipt: InventoryOperationReceipt;
  /** Committed compact catalogue fact, absent for an unchanged declaration. */
  readonly event?: InventoryCommittedEvent;
  /** Whether this operation published a catalogue event. */
  readonly published: boolean;
  /** Whether the retained operation supplied this result. */
  readonly replayed: boolean;
}

/** Validated touched publication accepted only at its captured shared fence. */
export interface CommitInventorySegmentedCatalogOperationInput extends InventoryOperationRead {
  /** Touched records and predecessor/result commitments validated by shared keyed admission. */
  readonly catalogDelta: InventoryCatalogDelta;
  /** Stable caller retry identity. */
  readonly operationId: string;
  /** Original declaration intent, independent of subsequent rebase. */
  readonly intentFingerprint: string;
  /** Record time selected before freezing this attempt. */
  readonly recordedAtEpochMs: number;
  /** Shared publication revision used to validate the declaration. */
  readonly expectedWorldRevision: number;
  /** Published journal sequence at that same revision. */
  readonly expectedRecordSequence: number;
  /** Compact catalogue event; unchanged declarations retain eventless receipts. */
  readonly event?: InventoryEventDraft;
}

/** A valid plan that needs the full world rather than an indexed event projection. */
export interface InventoryCatalogWorldPublication {
  /** No native plan was retained; core should publish this declaration through the canonical path. */
  readonly requiresWorldPublication: true;
}

/** Catalogue publication using exact records and the existing operation lifecycle. */
export interface InventorySegmentedCatalogStorageCapability
  extends InventoryCatalogKeyedReader, Pick<InventorySegmentedStockPlanningCapability, "readSegmentedStockHead"> {
  /** Freeze and publish the native plan; an explicit world decision differs from undefined on contention. */
  commitSegmentedCatalogOperation(input: CommitInventorySegmentedCatalogOperationInput): InventorySegmentedResult<InventoryCatalogPublicationResult | InventoryCatalogWorldPublication | undefined>;
}

/** Discover the complete current keyed catalogue publication capability. */
export function inventoryStorageSupportsSegmentedCatalog(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedCatalogStorageCapability {
  return inventoryStorageSupportsKeyedCatalog(storage) && typeof Reflect.get(storage, "commitSegmentedCatalogOperation") === "function";
}

/** Ordinary append/activation declaration needing only touched keys and dependency closure. */
export interface InventoryCatalogExtensionDeclaration {
  /** Select the incremental ordinary publication path. */
  readonly kind: "extension";
  /** Original added/activated identities, independent of the current head. */
  readonly extension: InventoryCatalogExtension;
}

/** Deliberate complete catalogue administration, permitted to inspect the complete retained snapshot. */
export interface InventoryCatalogCompleteDeclaration {
  /** Select explicit complete-catalogue publication. */
  readonly kind: "complete";
  /** Complete desired retained definition set. */
  readonly catalog: InventoryCatalog;
}

/** Explicit distinction between routine incremental declarations and complete catalogue administration. */
export type InventoryCatalogDeclaration = InventoryCatalogExtensionDeclaration | InventoryCatalogCompleteDeclaration;

/** Original extension and command metadata whose semantics are shared by every publication caller. */
export interface InventoryCatalogExtensionIntentInput extends InventoryCommandHeader {
  /** Added definitions and explicit active selections before any publication-time rebase. */
  readonly extension: InventoryCatalogExtension;
}

/** Freeze the same authored extension and optional header fields through both public entry points. */
export function inventoryCatalogExtensionIntentFingerprint(input: InventoryCatalogExtensionIntentInput): string {
  return inventoryIntentFingerprint([
    "catalog-extension", input.operationId, input.occurredAtEpochMs, input.actorId ?? null,
    input.sourcePartyId ?? null, input.destinationPartyId ?? null, input.sourceReference ?? null,
    input.reason ?? null, inventoryMetadataFingerprint(input.metadata), inventoryCatalogExtensionDigest(input.extension),
  ]);
}

/** Active revision that supplied omitted scalar declaration fields before publication. */
export interface InventoryCatalogActiveItemDependency {
  /** Stable item whose active revision supplied the inherited declaration. */
  readonly itemId: string;
  /** Exact revision that must still be active when this declaration is admitted. */
  readonly revisionId: string;
}

/** Shared declaration publication inputs. */
export interface CommitInventoryCatalogOperationInput {
  /** Durable storage exposing keyed publication for the ordinary native route. */
  readonly storage: InventoryDurableStorage;
  /** Original operation identity, occurrence and audit metadata. */
  readonly header: InventoryCommandHeader;
  /** Frozen declaration fingerprint computed before reading mutable state. */
  readonly intentFingerprint: string;
  /** Durable record clock; exact retained retries bypass it. */
  readonly clock?: InventoryClock;
  /** Original incremental or explicit complete declaration. */
  readonly declaration: InventoryCatalogDeclaration;
  /** Permit an unchanged declaration to retain an eventless receipt. */
  readonly allowUnchanged: boolean;
  /** An implicit first scalar revision may activate only while this item still has no active pointer. */
  readonly requireAbsentActiveItemId?: string;
  /** Recheck the active revision used to derive omitted fields before each fresh publication attempt. */
  readonly expectedActiveItem?: InventoryCatalogActiveItemDependency;
  /** Bound when competing publishers repeatedly advance the shared head. */
  readonly maxRevisionRetries?: number;
}

/** Captured admission supplied to a caller that needs a prepared semantic result before publication. */
interface PrepareInventoryCatalogPublicationLookupInput {
  /** Coherent exact records and relationship buckets at this attempt's predecessor. */
  readonly reader: InventoryCatalogKeyedReader;
  /** Normalized changed rows already admitted by the shared catalogue owner. */
  readonly catalogDelta: InventoryCatalogDelta;
}

/** Selected semantics and optional generated audit text bound to one admitted publication attempt. */
interface PreparedInventoryCatalogPublication {
  /** Exact selected family validated against this attempt's predecessor and admitted rows. */
  readonly catalog: InventoryCatalogLookup;
  /** Generated audit text may follow the accepted attempt without changing frozen authored intent. */
  readonly reason?: string;
}

/** Internal publication request that must prepare its selected semantic result before attempting the fence. */
interface CommitInventoryCatalogOperationWithLookupInput extends CommitInventoryCatalogOperationInput {
  /** Acquire and validate the result against this attempt's captured reader and admitted rows. */
  readonly prepareCatalog: (input: PrepareInventoryCatalogPublicationLookupInput) => Promise<PreparedInventoryCatalogPublication>;
  /** Return an unchanged prepared selection without retaining an eventless operation. */
  readonly unchangedIsRead?: boolean;
}

/** A winning fresh publication carries the lookup that was validated before its commit. */
interface InventoryPreparedCatalogPublicationResult extends InventoryCatalogPublicationResult {
  /** This exact attempt, rather than a retained operation, supplied the publication. */
  readonly replayed: false;
  /** Fully prepared selected semantics; returning it requires no further storage read. */
  readonly catalog: InventoryCatalogLookup;
}

/** A current unchanged scalar selection has no durable receipt or publication to replay. */
interface InventoryUnchangedCatalogSelectionResult {
  /** The admitted declaration did not change catalogue truth. */
  readonly published: false;
  /** Reading the current selection did not retain or resume an operation. */
  readonly replayed: false;
  /** Coherent selected semantics prepared against the captured catalogue root. */
  readonly catalog: InventoryCatalogLookup;
}

/** Retained replay deliberately leaves current catalogue selection to its caller. */
interface InventoryReplayedCatalogPublicationResult extends InventoryCatalogPublicationResult {
  /** No lookup from a losing or later planning attempt may stand in for a retained operation. */
  readonly replayed: true;
}

/** Prepare a selected result before each fresh attempt while preserving the separate retained-replay path. */
export function commitInventoryCatalogOperation(input: CommitInventoryCatalogOperationWithLookupInput): Promise<InventoryPreparedCatalogPublicationResult | InventoryReplayedCatalogPublicationResult | InventoryUnchangedCatalogSelectionResult>;
/** Publish an ordinary declaration without changing its receipt/event result shape. */
export function commitInventoryCatalogOperation(input: CommitInventoryCatalogOperationInput): Promise<InventoryCatalogPublicationResult>;
/** Publish/rebase the original declaration using exact keyed records and the existing frozen repair owner. */
export async function commitInventoryCatalogOperation(
  input: CommitInventoryCatalogOperationInput | CommitInventoryCatalogOperationWithLookupInput,
): Promise<InventoryCatalogPublicationResult | InventoryPreparedCatalogPublicationResult | InventoryUnchangedCatalogSelectionResult> {
  const { storage, header, intentFingerprint, declaration, allowUnchanged, maxRevisionRetries = 8 } = input;
  if (header.operationId.length === 0 || intentFingerprint.length === 0) throw new Error("Inventory operation identity and intent must not be empty.");
  if (!Number.isSafeInteger(maxRevisionRetries) || maxRevisionRetries <= 0) throw new Error("Catalogue extension maxRevisionRetries must be positive.");
  assertInventoryEpochMilliseconds(header.occurredAtEpochMs, "inventory catalogue occurrence time");
  /** Retained intent resolves before any keyed read, complete materialization, clock or rebase. */
  const replay = async (retained: InventoryDurableOperation | undefined): Promise<InventoryReplayedCatalogPublicationResult | undefined> => {
    if (retained === undefined) return undefined;
    if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
    const { receipt, event } = await replayInventoryOperation(storage, retained);
    if (receipt.eventId !== undefined && event === undefined) throw new Error("Inventory catalogue receipt references missing event.");
    return { receipt, ...(event === undefined ? {} : { event }), published: event !== undefined, replayed: true };
  };
  /** Native fences and canonical Begin retries consume the same caller-supplied publication budget. */
  let remainingPublicationAttempts = maxRevisionRetries;
  for (let attempt = 0; attempt < maxRevisionRetries && remainingPublicationAttempts > 0; attempt += 1) {
    const capture: InventoryOperationRead = {};
    const retained = await replay(await storage.readOperation(header.operationId, capture));
    if (retained !== undefined) return retained;
    const native = inventoryStorageSupportsSegmentedCatalog(storage) ? storage : undefined;
    // A complete declaration needs every retained definition, but no movements or balances.
    /** When present, this complete snapshot must match the captured publication head below. */
    let world: InventoryWorldState | undefined;
    let head: InventorySegmentedStockHead;
    if (native === undefined) {
      world = await storage.readWorld();
      head = { worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence, catalogRoot: world.catalogCommitment };
    } else {
      head = await (capture.snapshot ?? native).readSegmentedStockHead();
      if (declaration.kind === "complete" && !storage.readInventoryCatalogSnapshot) world = await storage.readWorld();
    }
    if (world !== undefined && (world.revision !== head.worldRevision || world.catalogCommitment !== head.catalogRoot)) continue;
    const canonicalReader = native !== undefined || world === undefined ? undefined : new InMemoryInventoryKeyedCatalogStore({ snapshot: world.catalog, catalogRoot: world.catalogCommitment });
    /** Once publication starts, a real staged storage failure must remain visible. */
    let publicationAttempted = false;
    try {
      let reader: InventoryCatalogKeyedReader | undefined = native ? capture.snapshot ?? native : canonicalReader;
      if (reader === undefined) throw new Error("Catalogue declaration has no captured reader.");
      if (declaration.kind === "complete") {
        const snapshot = world?.catalog ?? await storage.readInventoryCatalogSnapshot?.(head.catalogRoot);
        if (!snapshot) throw new Error("Complete catalogue publication requires its explicit complete snapshot.");
        assertInventoryCatalogRetainsSnapshot(declaration.catalog, snapshot);
        // The complete comparison already paid for every keyed record.
        reader = canonicalReader ?? new InMemoryInventoryKeyedCatalogStore({ snapshot, catalogRoot: head.catalogRoot });
      }
      const extension = declaration.kind === "extension" ? declaration.extension : inventoryCatalogSnapshot(declaration.catalog);
      if (input.requireAbsentActiveItemId !== undefined) {
        const [active] = await reader.readInventoryCatalogRecords({
          catalogRoot: head.catalogRoot,
          keys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.requireAbsentActiveItemId }],
        });
        if (active !== undefined) {
          throw new Error("Inventory item '" + input.requireAbsentActiveItemId + "' already has an active definition revision; select the scalar declaration again.");
        }
      }
      if (input.expectedActiveItem !== undefined) {
        const { itemId, revisionId } = input.expectedActiveItem;
        const [active] = await reader.readInventoryCatalogRecords({
          catalogRoot: head.catalogRoot,
          keys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: itemId }],
        });
        if (active?.kind !== InventoryCatalogRecordKind.ActiveItem || active.revisionId !== revisionId) {
          throw new Error("Inventory item '" + itemId + "' active definition revision changed; select the scalar declaration again.");
        }
      }
      const catalogDelta = await prepareInventoryCatalogDelta({ reader, catalogRoot: head.catalogRoot, extension });
      const changed = catalogDelta.records.length > 0;
      if (!changed && !allowUnchanged) throw new Error("This inventory catalogue is already the current durable catalogue.");
      const lookup = await prepareInventoryCatalogLookup({ reader, catalogRoot: head.catalogRoot, keys: [] });
      /** A failed result acquisition cannot follow a successful fresh commit; every fence retry prepares again. */
      const preparedCatalog = "prepareCatalog" in input ? await input.prepareCatalog({ reader, catalogDelta }) : undefined;
      /** Generated audit text and selected semantics must describe this same admitted attempt. */
      const event = changed ? createInventoryCatalogDeltaPublicationEvent({
        ...header, ...(preparedCatalog?.reason === undefined ? {} : { reason: preparedCatalog.reason }),
        catalog: lookup, catalogDelta,
      }) : undefined;
      if (!changed && "prepareCatalog" in input && input.unchangedIsRead && preparedCatalog !== undefined) {
        // A matching publisher may have retained the operation while this read was being prepared.
        const concurrent = await replay(await storage.readOperation(header.operationId));
        if (concurrent !== undefined) return concurrent;
        return { catalog: preparedCatalog.catalog, published: false, replayed: false };
      }
      const recordedAtEpochMs = input.clock?.nowEpochMs() ?? Date.now();
      assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
      publicationAttempted = true;
      if (native !== undefined) {
        remainingPublicationAttempts -= 1;
        const result = await native.commitSegmentedCatalogOperation({
          ...capture,
          catalogDelta, operationId: header.operationId, intentFingerprint, recordedAtEpochMs,
          expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence,
          ...(event === undefined ? {} : { event }),
        });
        if (result === undefined) continue;
        if (!("requiresWorldPublication" in result)) {
          if (result.replayed || preparedCatalog === undefined) return result;
          return { ...result, replayed: false, catalog: preparedCatalog.catalog };
        }
        // A declared world projection is not a failed CAS. Only this decision
        // permits materialization; ordinary contention must stay indexed.
        remainingPublicationAttempts += 1;
        world ??= await storage.readWorld();
        if (world.revision !== head.worldRevision || world.catalogCommitment !== head.catalogRoot) continue;
      }
      if (world === undefined) throw new Error("Canonical catalogue publication has no complete source.");
      const worldCatalog = canonicalReader ?? new InMemoryInventoryKeyedCatalogStore({
        snapshot: world.catalog, catalogRoot: head.catalogRoot,
      });
      worldCatalog.publish(catalogDelta);
      const catalog = inventoryCatalogFromSnapshot(worldCatalog.materialize());
      const result = await commitInventoryOperation({
        storage, operationId: header.operationId, intentFingerprint,
        maxRevisionRetries: remainingPublicationAttempts,
        /** Rebase a changed catalogue before every canonical retention check, including Begin retries. */
        /** Stock-only retries reuse the event; any catalogue-root change restarts admission and its absence condition. */
        catalog: (current) => {
          if (current.catalogCommitment !== head.catalogRoot) throw new InventoryCatalogRevisionConflictError(head.catalogRoot, current.catalogCommitment);
          return catalog;
        },
        clock: {
          /** Retain this attempt's time through canonical publication. */
          nowEpochMs: () => recordedAtEpochMs,
        },
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Charge each canonical Begin attempt while reusing this root's already prepared event. */
        plan: () => {
          remainingPublicationAttempts -= 1;
          return event === undefined ? {} : { event };
        },
      });
      const publication = { receipt: result.receipt, ...(result.event === undefined ? {} : { event: result.event }), published: result.event !== undefined, replayed: result.replayed };
      if (result.replayed || preparedCatalog === undefined) return publication;
      return { ...publication, replayed: false, catalog: preparedCatalog.catalog };
    } catch (error) {
      if (error instanceof InventoryApplyingOperationConflictError) {
        await resumeInventoryDurableOperation(storage, error.applyingOperationId);
        continue;
      }
      if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
      if (!publicationAttempted) {
        /** Only failure to look up a possible winner preserves the original admission error. */
        let retained: InventoryDurableOperation | undefined;
        try {
          retained = await storage.readOperation(header.operationId);
        } catch {
          throw error;
        }
        const concurrent = await replay(retained);
        if (concurrent !== undefined) return concurrent;
        // Captured reads can see part of a catalogue that a peer is still writing.
        if (native !== undefined && await readAfterInventoryFailure(error, /** Check whether a peer published another catalogue. */
          async () => (await native.readSegmentedStockHead()).catalogRoot !== head.catalogRoot)) continue;
      }
      throw error;
    }
  }
  const concurrent = await replay(await storage.readOperation(header.operationId));
  if (concurrent !== undefined) return concurrent;
  throw new Error("Inventory catalogue operation '" + header.operationId + "' could not rebase after " + maxRevisionRetries + " attempts.");
}
