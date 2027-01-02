import type { InventoryOnceAtomicDocument, InventoryOncePublicationDocumentPort } from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';

/** Portable singleton document family selected by the namespace's authority. */
export const INVENTORY_ONCE_HEAD_CLASS = 'head';
/** Portable immutable terminal-receipt family, indexed by exact entity identity. */
export const INVENTORY_ONCE_HISTORY_CLASS = 'history';
/** Maximum exact receipt addresses requested from the port at once. */
const RECEIPT_READ_BATCH = 256;

/** Discriminator for the one exclusive publication fence. */
export enum InventoryOnceFenceKind {
  /** No operation currently owns publication. */
  None = 'none',
  /** One ordinary inventory operation owns publication. */
  Operation = 'operation',
  /** One whole migration owns publication. */
  Migration = 'migration',
}

/** Compact terminal history discriminator. */
export enum InventoryOnceHistoryKind {
  /** Normal operation replay/abort history. */
  Operation = 'operation',
  /** Whole-migration replay/abort history. */
  Migration = 'migration',
}

/** Exact persisted columns that separate one terminal fence from a successor. */
export interface InventoryOnceDocumentTerminalHead {
  /** Publication namespace. */
  readonly namespaceId: string;
  /** Published world revision. */
  readonly revision: number;
  /** Current immutable published world id. */
  readonly worldBlobId: string;
  /** Current published world root. */
  readonly worldRoot: string;
  /** Current claimant type, or none. */
  readonly fenceKind: InventoryOnceFenceKind;
  /** Exact operation or migration owning this fence. */
  readonly fenceId: string;
  /** Frozen caller intent or migration plan digest. */
  readonly fenceIntent: string;
  /** Frozen immutable plan owned by this fence. */
  readonly fencePlanBlobId: string;
  /** Whether staging completed the target world write. */
  readonly worldWritten: boolean;
  /** Whether the staged world is now authoritative. */
  readonly worldPublished: boolean;
  /** Whether an exclusive abort was durably claimed. */
  readonly abortClaimed: boolean;
  /** Staged world evidence. */
  readonly targetWorldBlobId: string;
  /** Staged current-state repair manifest. */
  readonly targetStateBlobId: string;
  /** Published target commitment. */
  readonly targetWorldRoot: string;
}

/** Immutable terminal receipt before compaction releases its live fence. */
export interface InventoryOnceTerminalReceiptInput<Payload extends object = object> {
  /** Operation or migration receipt family within the namespace. */
  readonly kind: InventoryOnceHistoryKind;
  /** Original retry identity. */
  readonly entityId: string;
  /** Frozen original intent or migration plan digest. */
  readonly intent: string;
  /** State supplied by the operation or migration coordinator. */
  readonly state: 'completed' | 'aborted';
  /** Exact application-constructed terminal receipt data. */
  readonly payload: Payload;
}

/** Only the owning document adapter can mint a retained-receipt proof. */
const retainedReceipt = Symbol('inventory-once-terminal-receipt');

/** Verified immutable receipt evidence required to release a terminal fence. */
export interface InventoryOnceRetainedTerminalReceipt<Payload = object> {
  /** Actual adapter instance that read or verified the retained row. */
  readonly [retainedReceipt]: object;
  /** Operation or migration namespace. */
  readonly kind: InventoryOnceHistoryKind;
  /** Exact operation or migration identity originally frozen by that fence. */
  readonly entityId: string;
  /** Original intent matched against the fence before clearing. */
  readonly intent: string;
  /** Result that must agree with the durable publish or abort flags. */
  readonly state: 'completed' | 'aborted';
  /** Original decoded receipt, available to recovery callers. */
  readonly payload: Payload;
}

/** Own exact receipt writes and release of repaired terminal document fences. */
export class InventoryOncePublicationDocuments<Head extends InventoryOnceDocumentTerminalHead> {
  /** Bind a durable namespace and its authoritative, non-recursive head read. */
  constructor(
    /** Flat immutable rows and actual compare-and-set. */
    private readonly documents: InventoryOncePublicationDocumentPort,
    /** Stable inventory namespace, also included in receipt identity. */
    private readonly namespaceId: string,
    /** Deterministic singleton head id. */
    private readonly headObjectId: string,
    /** Read the primary head without invoking fence compaction. */
    private readonly readHead: () => Promise<Head>,
    /** Complete journal and current state before releasing a terminal claimant. */
    private readonly repair: (head: Head) => Promise<Head>,
  ) {}

  /** Read and verify immutable terminal receipt evidence from its exact retry identity. */
  async readTerminalReceipt<Payload>(
    kind: InventoryOnceHistoryKind,
    entityId: string,
  ): Promise<Payload | undefined> {
    return (await this.readTerminalReceiptEvidence<Payload>(kind, entityId))?.payload;
  }

  /** Obtain proof of an existing terminal row during fence compaction after restart. */
  async readTerminalReceiptEvidence<Payload>(
    kind: InventoryOnceHistoryKind,
    entityId: string,
  ): Promise<InventoryOnceRetainedTerminalReceipt<Payload> | undefined> {
    const document = await this.documents.read(INVENTORY_ONCE_HISTORY_CLASS, this.terminalId(kind, entityId));
    if (document === undefined) return undefined;
    if (
      document.namespaceId !== this.namespaceId || document.kind !== kind || document.entityId !== entityId
    ) throw new Error('InventoryOnce terminal history identity mismatch.');
    const payload = document.payload;
    if (typeof payload !== 'string')
      throw new Error("InventoryOnce durable field 'payload' must be a string.");
    if (document.payloadDigest !== inventoryOnceDurableDigest(payload))
      throw new Error('InventoryOnce terminal history payload digest mismatch.');
    const state = document.state;
    const intent = document.intent;
    if ((state !== 'completed' && state !== 'aborted') || typeof intent !== 'string')
      throw new Error('InventoryOnce terminal history disposition is malformed.');
    return { [retainedReceipt]: this, kind, entityId, intent, state, payload: JSON.parse(payload) as Payload };
  }

  /** Find the first identity with a terminal receipt, using bounded reads in input order. */
  async findRetainedIdentity(
    kind: InventoryOnceHistoryKind,
    entityIds: readonly string[],
  ): Promise<string | undefined> {
    for (let offset = 0; offset < entityIds.length; offset += RECEIPT_READ_BATCH) {
      const objectIds: string[] = [];
      for (const entityId of entityIds.slice(offset, offset + RECEIPT_READ_BATCH))
        objectIds.push(this.terminalId(kind, entityId));
      const rows = await this.documents.readMany(INVENTORY_ONCE_HISTORY_CLASS, objectIds);
      for (let index = 0; index < rows.length; index++)
        if (rows[index] !== undefined) return entityIds[offset + index];
    }
    return undefined;
  }

  /** Freeze the byte-for-byte original receipt and disallow changed terminal retries. */
  async writeTerminalReceipt<Payload extends object>({ kind, entityId, intent, state, payload }: InventoryOnceTerminalReceiptInput<Payload>): Promise<InventoryOnceRetainedTerminalReceipt<Payload>> {
    const objectId = this.terminalId(kind, entityId);
    const payloadText = JSON.stringify(payload);
    const document: InventoryOnceAtomicDocument = {
      namespaceId: this.namespaceId, kind, entityId, intent, state,
      payload: payloadText, payloadDigest: inventoryOnceDurableDigest(payloadText),
    };
    // An atomic create proves these exact bytes won. Only a collision needs comparison.
    if (await this.documents.create(INVENTORY_ONCE_HISTORY_CLASS, objectId, document) === 'created')
      return { [retainedReceipt]: this, kind, entityId, intent, state, payload };
    const existing = await this.documents.read(INVENTORY_ONCE_HISTORY_CLASS, objectId);
    if (existing === undefined)
      throw new Error('InventoryOnce terminal history disappeared after creation.');
    for (const [key, value] of Object.entries(document)) {
      if (existing[key] !== value)
        throw new Error(`InventoryOnce terminal history changed immutable field '${key}'.`);
    }
    return { [retainedReceipt]: this, kind, entityId, intent, state, payload };
  }

  /** Release a terminal fence without changing the published pointer, even when a peer won the clear. */
  async releaseTerminalFence(
    evidence: InventoryOnceRetainedTerminalReceipt<unknown>,
    head: Head,
  ): Promise<void> {
    const kind = evidence.kind === InventoryOnceHistoryKind.Operation
      ? InventoryOnceFenceKind.Operation : InventoryOnceFenceKind.Migration;
    const id = evidence.entityId;
    if (
      evidence[retainedReceipt] !== this || head.namespaceId !== this.namespaceId ||
      head.fenceKind !== kind || head.fenceId !== id || head.fenceIntent !== evidence.intent ||
      (evidence.state === 'completed'
        ? !head.worldPublished || head.abortClaimed
        : head.worldPublished || !head.abortClaimed)
    ) throw new Error('InventoryOnce terminal receipt disagrees with its live fence.');
    await this.repair(head);
    const cleared = await this.documents.compareAndSet(
      INVENTORY_ONCE_HEAD_CLASS, this.headObjectId,
      terminalFenceExpectation(kind, id, head), clearInventoryOnceFenceFields(),
    );
    if (!cleared) {
      const current = await this.readHead();
      if (current.fenceKind === kind && current.fenceId === id)
        throw new Error(`InventoryOnce ${kind} fence compaction CAS failed.`);
    }
  }

  /** Encode every identity component before forming the immutable receipt address. */
  private terminalId(kind: InventoryOnceHistoryKind, id: string): string {
    return inventoryOnceDurableObjectId(JSON.stringify(['inventoryonce:history:v1', this.namespaceId, kind, id]));
  }
}

/** Build every reset fence field so stale state cannot survive compaction. */
export function clearInventoryOnceFenceFields(): InventoryOnceAtomicDocument {
  return {
    fenceKind: InventoryOnceFenceKind.None,
    fenceId: '',
    fenceIntent: '',
    fencePlanBlobId: '',
    fenceBaseRevision: 0,
    fenceBaseWorldRoot: '',
    fenceRecordedAt: 0,
    eventWritten: false,
    projectionWritten: false,
    reservationsWritten: false,
    countsWritten: false,
    receiptWritten: false,
    worldWritten: false,
    worldPublished: false,
    abortClaimed: false,
    targetWorldBlobId: '',
    targetStateBlobId: '',
    targetWorldRoot: '',
  };
}

/** Restrict terminal release to its exact original publication owner. */
function terminalFenceExpectation(
  fenceKind: InventoryOnceFenceKind.Operation | InventoryOnceFenceKind.Migration,
  fenceId: string,
  head: InventoryOnceDocumentTerminalHead
): InventoryOnceAtomicDocument {
  return {
    namespaceId: head.namespaceId,
    revision: head.revision,
    worldBlobId: head.worldBlobId,
    worldRoot: head.worldRoot,
    fenceKind,
    fenceId,
    fenceIntent: head.fenceIntent,
    fencePlanBlobId: head.fencePlanBlobId,
    worldWritten: head.worldWritten,
    worldPublished: head.worldPublished,
    abortClaimed: head.abortClaimed,
    targetWorldBlobId: head.targetWorldBlobId,
    targetStateBlobId: head.targetStateBlobId,
    targetWorldRoot: head.targetWorldRoot,
  };
}
