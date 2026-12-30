// Optional database adapter machinery; the main entry point does not import it.
export {
  InventoryDocumentPublicationRepair,
  type InventoryDocumentPublicationEvent,
  type InventoryDocumentPublicationHead,
  type InventoryDocumentPublicationRepairPort,
} from './document-storage/publication-repair.js';
export {
  applyInventoryDocumentStatePlan,
  type InventoryDocumentStateRepairInput,
  type InventoryDocumentStateRepairPlan,
} from './document-storage/state-plan-repair.js';
export type {
  InventoryOnceAtomicClassFields,
  InventoryOnceAtomicDocument,
  InventoryOnceAtomicFieldKind,
  InventoryOnceAtomicScalar,
  InventoryOnceImmutableDocumentPort,
} from './document-storage/document-port.js';
export {
  createInventoryOnceImmutableBlobStore,
  inventoryOnceDurableDigest,
  inventoryOnceDurableObjectId,
  INVENTORY_ONCE_BLOB_CLASS,
  INVENTORY_ONCE_CHUNK_CLASS,
  type InventoryOnceImmutableBlobStore,
  type InventoryOnceImmutableBlobReference,
  type InventoryOnceImmutableBlobStoreInput,
} from './document-storage/immutable-blob-store.js';
export {
  InventoryOnceImmutableStatePlanStore,
  INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES,
  type InventoryOnceStatePlan,
  type InventoryOnceStatePlanManifest,
  type InventoryOnceStatePlanPage,
  type InventoryOnceStatePlanPageReference,
} from './document-storage/immutable-state-plan-store.js';
export type {
  InventoryOnceIndexedJournalPort,
  InventoryOnceJournalPostingQuery,
} from './document-storage/document-port.js';
export {
  InventoryOnceIndexedJournal,
  INVENTORY_ONCE_JOURNAL_EVENT_FAMILY,
  INVENTORY_ONCE_JOURNAL_POSTING_FAMILY,
} from './document-storage/indexed-journal.js';
export type { InventoryOncePublicationDocumentPort } from './document-storage/document-port.js';
export {
  InventoryOncePublicationDocuments,
  clearInventoryOnceFenceFields,
  InventoryOnceFenceKind,
  InventoryOnceHistoryKind,
  INVENTORY_ONCE_HEAD_CLASS,
  INVENTORY_ONCE_HISTORY_CLASS,
  type InventoryOnceDocumentTerminalHead,
  type InventoryOnceTerminalReceiptInput,
  type InventoryOnceRetainedTerminalReceipt,
} from './document-storage/publication-documents.js';
export {
  InventoryOnceWorldDeltaDocuments,
  INVENTORY_ONCE_WORLD_DELTA_FAMILY,
  type InventoryOnceAppendHead,
  type InventoryOnceWorldDeltaDocument,
  type InventoryOnceWorldDeltaStageInput,
} from './document-storage/world-delta-documents.js';
export {
  AtomicDocumentInventoryOnceDurableStorage,
  createAtomicDocumentInventoryOnceDurableStorage,
  type AtomicDocumentInventoryOnceDurableStorageInput,
  type InventoryOnceDocumentExtension,
  type InventoryOnceDocumentFactReader,
  type InventoryOnceDocumentPagePredecessor,
} from './document-storage/atomic-document-storage.js';
export {
  InventoryOnceAtomicCreateResult,
  type InventoryOnceAtomicDocumentPort,
  type InventoryOnceStateRecordQuery,
} from './document-storage/document-port.js';
export {
  withInventoryReadSnapshot,
  type InventoryOnceReadSnapshot,
  type InventoryOnceDocumentReadSnapshot,
  type InventoryOnceReadSnapshotStorage,
} from './document-storage/read-snapshot.js';
export {
  inventoryOnceStateFact,
  inventoryOnceStockIndexFields,
  inventoryOncePositionFact,
  inventoryOncePlacementFact,
  inventoryOnceStatePlan,
  inventoryOnceStatePlanFromWorlds,
  emptyInventoryOnceStateRoots,
  InventoryOnceIndexedState,
  type InventoryOnceStateFact,
  type InventoryOnceStatePlan as InventoryOnceIndexedStatePlan,
  type InventoryOnceStateRoots,
} from './document-storage/indexed-state.js';
export { InventoryOnceStateRecordKind, INVENTORY_ONCE_STATE_RECORD_FAMILY } from './document-storage/record-contract.js';
export type { InventoryOncePhysicalStock } from "./inventory-reports.js";
export { InventoryOnceIndexedReaders } from './document-storage/indexed-state-readers.js';
export { InventoryOnceIndexedReservations } from './document-storage/indexed-reservations.js';
export {
  inventoryOnceReservationNodeKey,
  inventoryOnceReservationTrees,
  type InventoryOnceReservationTreeNode,
  type InventoryOnceReservationTreeRoot,
} from './document-storage/indexed-reservation-tree.js';
