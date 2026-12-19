import type { InventoryOnceAtomicDocument, InventoryOncePublicationDocumentPort } from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';

/** Portable singleton document family selected by the namespace's authority. */
export const INVENTORY_ONCE_HEAD_CLASS = 'head';
/** Portable immutable terminal-receipt family, indexed by exact entity identity. */
export const INVENTORY_ONCE_HISTORY_CLASS = 'history';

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
export interface InventoryOnceTerminalReceiptInput {
  /** Operation or migration receipt family within the namespace. */
  readonly kind: InventoryOnceHistoryKind;
  /** Original retry identity. */
  readonly entityId: string;
  /** Frozen original intent or migration plan digest. */
  readonly intent: string;
  /** State supplied by the operation or migration coordinator. */
  readonly state: 'completed' | 'aborted';
  /** Exact application-constructed terminal receipt data. */
  readonly payload: object;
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
    const document = await this.documents.read(
      INVENTORY_ONCE_HISTORY_CLASS, this.historyObjectId(kind, entityId),
    );
    if (document === undefined) return undefined;
    if (
      document.namespaceId !== this.namespaceId || document.kind !== kind || document.entityId !== entityId
    ) throw new Error('InventoryOnce terminal history identity mismatch.');
    const payload = document.payload;
    if (typeof payload !== 'string')
      throw new Error("InventoryOnce durable field 'payload' must be a string.");
    if (document.payloadDigest !== inventoryOnceDurableDigest(payload))
      throw new Error('InventoryOnce terminal history payload digest mismatch.');
    return JSON.parse(payload) as Payload;
  }

  /** Freeze the byte-for-byte original receipt and disallow changed terminal retries. */
  async writeTerminalReceipt({ kind, entityId, intent, state, payload }: InventoryOnceTerminalReceiptInput): Promise<void> {
    const objectId = this.historyObjectId(kind, entityId);
    const payloadText = JSON.stringify(payload);
    const document: InventoryOnceAtomicDocument = {
      namespaceId: this.namespaceId, kind, entityId, intent, state,
      payload: payloadText, payloadDigest: inventoryOnceDurableDigest(payloadText),
    };
    await this.documents.create(INVENTORY_ONCE_HISTORY_CLASS, objectId, document);
    const existing = await this.documents.read(INVENTORY_ONCE_HISTORY_CLASS, objectId);
    if (existing === undefined)
      throw new Error('InventoryOnce terminal history disappeared after creation.');
    for (const [key, value] of Object.entries(document)) {
      if (existing[key] !== value)
        throw new Error(`InventoryOnce terminal history changed immutable field '${key}'.`);
    }
  }

  /** Release a terminal fence without changing the published pointer, even when a peer won the clear. */
  async releaseTerminalFence(
    kind: InventoryOnceFenceKind.Operation | InventoryOnceFenceKind.Migration,
    id: string,
    head: Head,
  ): Promise<void> {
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

  /** Preserve the original terminal receipt address. */
  private historyObjectId(kind: InventoryOnceHistoryKind, id: string): string {
    return inventoryOnceDurableObjectId(`inventoryonce:history:${this.namespaceId}:${kind}:${id}`);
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
