import type { InventoryOnceAtomicClassFields, InventoryOnceAtomicDocument } from './document-port.js';
import { INVENTORY_ONCE_WORLD_DELTA_FAMILY } from './world-delta-documents.js';

/** Portable current state document family. */
export const INVENTORY_ONCE_STATE_RECORD_FAMILY = 'state';

/** Current native facts stored independently under the one inventory publication revision. */
export enum InventoryOnceStateRecordKind {
  /** One exact current stock position. */
  Position = "position",
  /** Live detached/missing rows by last direct placement, separate from on-shelf positions. */
  WhereaboutsPosition = "whereabouts-position",
  /** One direct placement edge. */
  Placement = "placement",
  /** One current placement node definition. */
  PlacementDefinition = "placement-definition",
  /** First retained event owning a placement metadata identity, including retired definitions. */
  PlacementDefinitionRoot = "placement-definition-root",
  /** Lifetime item-scoped serial binding retained even after its placement definition is retired. */
  PlacementEmbodimentBinding = "placement-embodiment-binding",
  /** One currently effective core association or transformation genealogy relation. */
  TraceabilityRelation = "traceability-relation",
  /** One complete core-owned keyed catalogue definition or pointer record. */
  CatalogRecord = "catalog-record",
  /** One retained revision membership in an exact catalogue relationship bucket. */
  CatalogIndex = "catalog-index",
  /** One current lot definition. */
  Lot = "lot",
  /** First event for a lot identity, retained even when its current definition is removed. */
  LotRoot = "lot-root",
  /** One current reservation claim. */
  Reservation = "reservation",
  /** Exact current raw-Active claim membership in its frozen item revision, independent of expiry. */
  ReservationRevisionDependency = "reservation-revision-dependency",
  /** One immutable reservation lifecycle operation. */
  ReservationOperation = "reservation-operation",
  /** Exact latest lifecycle evidence, including terminal versions, by reservation identity. */
  ReservationCurrentOperation = "reservation-current-operation",
  /** Explicit initialization version for the private historical reservation index. */
  ReservationIndexVersion = "reservation-index-version",
  /** Exact core posting root and its physical interval count. */
  ReservationIndexRoot = "reservation-index-root",
  /** Augmented historical interval node accessed only by native objectId lookup. */
  ReservationIndexNode = "reservation-index-node",
  /** Core posting keys for one lifecycle interval, checked before hydrating full operation evidence. */
  ReservationIndexInterval = "reservation-index-interval",
  /** Exact structured transfer metadata, independent of stock enumeration. */
  Transfer = "transfer",
  /** One unfinished transfer membership per distinct retained source-line item revision. */
  TransferRevisionDependency = "transfer-revision-dependency",
  /** One current count session. */
  Count = "count",
  /** Exact current Started or Observed count membership in its frozen item revision. */
  CountRevisionDependency = "count-revision-dependency",
  /** Exact count lifecycle operation retained for retries after restart. */
  CountOperation = "count-operation",
}


/** Exact scalar shape of this durable record family. */
export const InventoryOnceDurableHeadFields: InventoryOnceAtomicClassFields = {
  namespaceId: "String",
  revision: "Number",
  recordSequence: "Number",
  journalIndexedThrough: "Number",
  stateIndexedRevision: "Number",
  stateRootsJson: "String",
  targetStateBlobId: "String",
  catalogBlobId: "String",
  catalogRoot: "String",
  worldBlobId: "String",
  worldRoot: "String",
  worldDeltaHeadId: "String",
  worldDeltaCount: "Number",
  fenceKind: "String",
  fenceEpoch: "Number",
  fenceId: "String",
  fenceIntent: "String",
  fencePlanBlobId: "String",
  fenceBaseRevision: "Number",
  fenceBaseWorldRoot: "String",
  fenceRecordedAt: "Number",
  eventWritten: "Boolean",
  projectionWritten: "Boolean",
  reservationsWritten: "Boolean",
  countsWritten: "Boolean",
  receiptWritten: "Boolean",
  worldWritten: "Boolean",
  worldPublished: "Boolean",
  abortClaimed: "Boolean",
  targetWorldBlobId: "String",
  targetWorldRoot: "String",
};

/** Exact scalar shape of this durable record family. */
export const InventoryOnceDurableHistoryFields: InventoryOnceAtomicClassFields = {
  namespaceId: "String",
  kind: "String",
  entityId: "String",
  intent: "String",
  state: "String",
  payload: "String",
  payloadDigest: "String",
};

/** Exact scalar shape of this durable record family. */
export const InventoryOnceStateRecordFields: InventoryOnceAtomicClassFields = {
  namespaceId: "String",
  recordKind: "String",
  recordKey: "String",
  revision: "Number",
  present: "Boolean",
  itemId: "String",
  itemRevisionId: "String",
  placementNodeId: "String",
  parentNodeId: "String",
  serialId: "String",
  positionId: "String",
  genealogyFromNodeIdentity: "String",
  catalogIndexBucket: "String",
  // Secondary columns only. They are derived when writing the current index,
  // never serialized into an immutable plan or used to compute a stock root.
  lotIdentity: "String",
  countSourceKey: "String",
  hasUseBy: "Boolean",
  activeFrom: "Number",
  activeThrough: "Number",
  payloadJson: "String",
};

/** Exact scalar shape of this durable record family. */
export const InventoryOnceWorldDeltaFields: InventoryOnceAtomicClassFields = {
  namespaceId: "String",
  operationId: "String",
  intentFingerprint: "String",
  previousDeltaId: "String",
  baseRevision: "Number",
  nextRevision: "Number",
  recordedAtEpochMs: "Number",
  eventJson: "String",
  eventSha256: "String",
  countDeltaJson: "String",
  countDeltaSha256: "String",
  reservationDeltaJson: "String",
  reservationDeltaSha256: "String",
  stateChangesJson: "String",
  stateChangesSha256: "String",
};

/** One independently indexed current position, placement, metadata or claim fact. */
export type InventoryOnceStateRecordType = {
  /** Stable inventory stream. */
  readonly namespaceId: string;
  /** Native fact table. */
  readonly recordKind: string;
  /** Exact core identity; the deterministic object id includes the namespace and kind. */
  readonly recordKey: string;
  /** Last published revision that wrote this row. */
  readonly revision: number;
  /** False retains a deleted row's revision so an older repair cannot resurrect it. */
  readonly present: boolean;
  /** Item index; empty for facts that are not item-scoped. */
  readonly itemId: string;
  /** Frozen item revision index; empty for facts without an item revision. */
  readonly itemRevisionId: string;
  /** Direct placement index; empty means this fact has no direct placement. */
  readonly placementNodeId: string;
  /** Direct parent index for topology, never a copied descendant path. */
  readonly parentNodeId: string;
  /** Item-qualified serial lookup; empty for non-serial facts. */
  readonly serialId: string;
  /** Exact held position; empty identifies a broad claim posting. */
  readonly positionId: string;
  /** Exact core source-node identity for genealogy; empty for other facts. */
  readonly genealogyFromNodeIdentity: string;
  /** Exact catalogue relationship bucket; empty for other facts. */
  readonly catalogIndexBucket: string;
  /** Inclusive lower claim activity bound for database filtering. */
  readonly activeFrom: number;
  /** Exclusive upper claim activity bound for database filtering. */
  readonly activeThrough: number;
  /** Exact current native value, plus retained FIFO start for a position. */
  readonly payloadJson: string;
};

/** One immutable published native operation with its changed-row repair evidence. */
export type InventoryOnceWorldDeltaType = {
  /** Inventory namespace whose head published this operation. */
  readonly namespaceId: string;
  /** Exact caller retry identity. */
  readonly operationId: string;
  /** Original command intent retained independently of current stock. */
  readonly intentFingerprint: string;
  /** Previous published operation used only for explicit whole-world reconstruction. */
  readonly previousDeltaId: string;
  /** Revision against which this operation was accepted. */
  readonly baseRevision: number;
  /** Published revision after this operation, including an eventless receipt. */
  readonly nextRevision: number;
  /** Durable clock instant frozen before the first write. */
  readonly recordedAtEpochMs: number;
  /** Exact committed core event, or JSON null for an eventless operation. */
  readonly eventJson: string;
  /** Digest of the exact optional event bytes. */
  readonly eventSha256: string;
  /** Core-owned count row and lifecycle operation, or JSON null. */
  readonly countDeltaJson: string;
  /** Digest of the count lifecycle facts. */
  readonly countDeltaSha256: string;
  /** Core-owned reservation row and immutable lifecycle evidence, or JSON null. */
  readonly reservationDeltaJson: string;
  /** Digest of the reservation facts. */
  readonly reservationDeltaSha256: string;
  /** Exact changed current rows, frozen before publication for crash repair. */
  readonly stateChangesJson: string;
  /** Digest of every changed row in the repair plan. */
  readonly stateChangesSha256: string;
};

/** Return one stored document or fail with the family that was unexpectedly missing. */
function requireStoredDocument(
  family: string,
  document: InventoryOnceAtomicDocument | undefined
): InventoryOnceAtomicDocument {
  if (document === undefined) throw new Error(`InventoryOnce ${family} document is missing.`);
  return document;
}

/** Read one required string column from a stored document. */
function readStoredString(document: InventoryOnceAtomicDocument, field: string): string {
  const value = document[field];
  if (typeof value !== "string") throw new Error(`InventoryOnce stored field '${field}' is not a string.`);
  return value;
}

/** Read one required finite number column from a stored document. */
function readStoredNumber(document: InventoryOnceAtomicDocument, field: string): number {
  const value = document[field];
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`InventoryOnce stored field '${field}' is not a finite number.`);
  return value;
}

/** Read one required boolean column from a stored document. */
function readStoredBoolean(document: InventoryOnceAtomicDocument, field: string): boolean {
  const value = document[field];
  if (typeof value !== "boolean") throw new Error(`InventoryOnce stored field '${field}' is not a boolean.`);
  return value;
}

/** Decode one stored state-record document into its typed columns. */
export function decodeInventoryOnceStateRecord(
  document: InventoryOnceAtomicDocument | undefined
): InventoryOnceStateRecordType {
  const raw = requireStoredDocument(INVENTORY_ONCE_STATE_RECORD_FAMILY, document);
  return {
    namespaceId: readStoredString(raw, "namespaceId"),
    recordKind: readStoredString(raw, "recordKind"),
    recordKey: readStoredString(raw, "recordKey"),
    revision: readRevision(raw, "revision"),
    present: readStoredBoolean(raw, "present"),
    itemId: readStoredString(raw, "itemId"),
    itemRevisionId: readStoredString(raw, "itemRevisionId"),
    placementNodeId: readStoredString(raw, "placementNodeId"),
    parentNodeId: readStoredString(raw, "parentNodeId"),
    serialId: readStoredString(raw, "serialId"),
    positionId: readStoredString(raw, "positionId"),
    genealogyFromNodeIdentity: readStoredString(raw, "genealogyFromNodeIdentity"),
    catalogIndexBucket: readStoredString(raw, "catalogIndexBucket"),
    activeFrom: readStoredNumber(raw, "activeFrom"),
    activeThrough: readStoredNumber(raw, "activeThrough"),
    payloadJson: readStoredString(raw, "payloadJson"),
  };
}

/** Decode one stored published-operation document into its typed columns. */
export function decodeInventoryOnceWorldDelta(
  document: InventoryOnceAtomicDocument | undefined
): InventoryOnceWorldDeltaType {
  const raw = requireStoredDocument(INVENTORY_ONCE_WORLD_DELTA_FAMILY, document);
  return {
    namespaceId: readStoredString(raw, "namespaceId"),
    operationId: readStoredString(raw, "operationId"),
    intentFingerprint: readStoredString(raw, "intentFingerprint"),
    previousDeltaId: readStoredString(raw, "previousDeltaId"),
    baseRevision: readRevision(raw, "baseRevision"),
    nextRevision: readRevision(raw, "nextRevision"),
    recordedAtEpochMs: readStoredNumber(raw, "recordedAtEpochMs"),
    eventJson: readStoredString(raw, "eventJson"),
    eventSha256: readStoredString(raw, "eventSha256"),
    countDeltaJson: readStoredString(raw, "countDeltaJson"),
    countDeltaSha256: readStoredString(raw, "countDeltaSha256"),
    reservationDeltaJson: readStoredString(raw, "reservationDeltaJson"),
    reservationDeltaSha256: readStoredString(raw, "reservationDeltaSha256"),
    stateChangesJson: readStoredString(raw, "stateChangesJson"),
    stateChangesSha256: readStoredString(raw, "stateChangesSha256"),
  };
}


/** Revisions remain nonnegative safe integers in the existing storage format. */
function readRevision(row: InventoryOnceAtomicDocument, column: string): number {
  const value = readStoredNumber(row, column);
  if (!Number.isSafeInteger(value) || value < 0)
    throw Error(`InventoryOnce durable field '${column}' must be a non-negative safe integer.`);
  return value;
}
