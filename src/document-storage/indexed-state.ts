import { inventoryCountSourceKey } from '../counts.js';
import { compareInventoryIdentityText } from '../ordering.js';
import {
  INVENTORY_ONCE_STATE_RECORD_FAMILY,
  InventoryOnceStateRecordFields,
  InventoryOnceStateRecordKind as Kind,
  decodeInventoryOnceStateRecord,
  type InventoryOnceStateRecordType,
} from './record-contract.js';
import type {
  InventoryCount,
  InventoryStockPosition,
  InventoryTransfer,
  InventoryWorldState,
} from '../index.js';
import {
  InventoryReservationStatus,
  InventoryTraceabilityRelationKind,
  inventoryLotIdentity,
  type InventoryProjectedLotDefinition,
  type InventoryProjectedPlacementNodeDefinition,
  inventoryTraceabilityNodeIdentity,
  inventoryTraceabilityRelationIdentity,
  type InventoryPlacementRelation,
  type InventoryReservation,
  type InventoryReservationOperation,
  type InventoryTraceabilityRelation,
} from '../kernel.js';
import {
  inventoryCatalogKeyIdentity,
  inventoryCatalogRecordIndexMemberships,
  inventoryCatalogRecordsFromSnapshot,
  inventoryReservationRevisionDependencyKeys,
  inventoryCountRevisionDependencyKeys,
  inventoryTransferRevisionDependencyKeys,
  type InventoryCatalogRecord,
} from '../storage-api.js';
import {
  InventoryOnceAtomicCreateResult,
  type InventoryOnceAtomicDocumentPort,
  type InventoryOnceStateRecordQuery,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicScalar,
} from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';
import {
  inventoryOnceReservationNodeKey,
  inventoryOnceReservationTrees,
} from './indexed-reservation-tree.js';

/** Derive secondary search columns when publishing a current state row. */
function inventoryOnceStockIndexFields({ recordKind, payloadJson }: InventoryOnceStateFact) {
  // Deletion markers have no payload. Only the owning record kind defines its payload shape.
  let countSourceKey = '';
  let lotIdentity = '';
  let hasUseBy = false;
  let activeHolder = false;
  if (payloadJson) {
    if (recordKind === Kind.Position || recordKind === Kind.WhereaboutsPosition) {
      const { itemId, lotId } = (JSON.parse(payloadJson) as InventoryOnceIndexedPosition).position.key;
      if (lotId !== undefined) lotIdentity = inventoryLotIdentity(itemId, lotId);
    } else if (recordKind === Kind.Count) {
      const { selector, sourceReference } = JSON.parse(payloadJson) as InventoryCount;
      if (sourceReference !== undefined) countSourceKey = inventoryCountSourceKey(selector.itemId, sourceReference);
    } else if (recordKind === Kind.Lot) {
      hasUseBy = (JSON.parse(payloadJson) as InventoryProjectedLotDefinition).definition.expiresAtEpochMs !== undefined;
    } else if (recordKind === Kind.PlacementDefinition) {
      const { definition, retiredByEventId } = JSON.parse(payloadJson) as InventoryProjectedPlacementNodeDefinition;
      hasUseBy = definition.useByEpochMs !== undefined;
      activeHolder = !retiredByEventId && definition.acceptsPlacement !== false && definition.embodiedBy !== undefined;
    }
  }
  return {
    ...(lotIdentity && { lotIdentity }),
    ...(countSourceKey && { countSourceKey }),
    ...(hasUseBy && { hasUseBy }),
    ...(activeHolder && { activeHolder }),
  };
}

/** One exact stored stock row and its native positive-layer provenance. */
export interface InventoryOnceIndexedPosition {
  /** Exact signed stock value produced by InventoryOnce. */
  readonly position: InventoryStockPosition;
  /** Start of the uninterrupted positive layer, absent on deficits. */
  readonly layerStartedAtEpochMs?: number;
}

/** A frozen row value; namespace and publication revision belong to the fence. */
export type InventoryOnceStateFact = Omit<InventoryOnceStateRecordType, 'namespaceId' | 'revision'>;

/** Order-independent authenticated aggregate over keyed storage facts. */
interface StateAggregate {
  /** Number of present facts. */
  readonly count: number;
  /** First domain-separated 256-bit modular sum. */
  readonly first: string;
  /** Independent second sum protects the storage multiset commitment. */
  readonly second: string;
}

/** Compact authenticated roots, independent of journal size. */
export interface InventoryOnceStateRoots {
  /** Current exact positions, including their FIFO provenance. */
  readonly position: StateAggregate;
  /** Current direct-parent relations. */
  readonly placement: StateAggregate;
}

/** Immutable repair evidence written before its head is published. */
export interface InventoryOnceStatePlan {
  /** Changed current rows, including revision-preserving tombstones. */
  readonly rows: readonly InventoryOnceStateFact[];
  /** Optional immutable before-images selected for an extension's inline repair page. */
  readonly previousRows?: readonly InventoryOnceStateFact[];
  /** Exact resulting aggregates for constant-size segment root reads. */
  readonly roots: InventoryOnceStateRoots;
}

/** Default page width used to compare a full state walk with selected item lookups. */
export const INVENTORY_STATE_PAGE_SIZE = 256;
const MODULUS = 1n << 256n;

/** Genesis aggregates contain no native stock or topology rows. */
export function emptyInventoryOnceStateRoots(): InventoryOnceStateRoots {
  return {
    position: { count: 0, first: '0', second: '0' },
    placement: { count: 0, first: '0', second: '0' },
  };
}

/** Hash a constant-size storage commitment without loading its rows. */
export function inventoryOnceStateRoot(
  roots: InventoryOnceStateRoots,
  kind: 'position' | 'placement'
): string {
  return inventoryOnceDurableDigest(JSON.stringify([kind, roots[kind]]));
}

/** Unused query columns need no space in an immutable repair plan. */
const emptyIndexes = {
  itemId: '', itemRevisionId: '', placementNodeId: '', parentNodeId: '', serialId: '',
  positionId: '', genealogyFromNodeIdentity: '',
  activeFrom: 0, activeThrough: Number.MAX_SAFE_INTEGER,
};

/** Builtin kinds never selected by an active interval. Host kinds may be, so they are not listed. */
const kindsWithoutInterval = new Set<string>(Object.values(Kind));
kindsWithoutInterval.delete(Kind.Count);
kindsWithoutInterval.delete(Kind.Reservation);

/** Keep the full row identity and payload, plus just its populated lookup columns. */
export function compactInventoryRepairFact(row: InventoryOnceStateFact) {
  const { recordKind, recordKey, present, payloadJson } = row;
  const indexes: Partial<typeof emptyIndexes> = {};
  for (const field of Object.keys(emptyIndexes) as (keyof typeof emptyIndexes)[]) {
    if (row[field] !== emptyIndexes[field]) Object.assign(indexes, { [field]: row[field] });
  }
  return { recordKind, recordKey, present, ...indexes, payloadJson };
}

/** Restore every query column before replacing a live row, including columns that must be cleared. */
export function expandInventoryRepairFact(row: ReturnType<typeof compactInventoryRepairFact>): InventoryOnceStateFact {
  return { ...emptyIndexes, ...row };
}

/** Build a present fact with a JSON-serializable value, including deliberate null. Omission is not a value. */
export function inventoryOnceStateFact(
  recordKind: string,
  recordKey: string,
  value: object | string | number | boolean | null,
  indexes: Partial<typeof emptyIndexes> = {}
): InventoryOnceStateFact {
  return {
    recordKind,
    recordKey,
    present: true,
    itemId: indexes.itemId ?? '',
    itemRevisionId: indexes.itemRevisionId ?? '',
    placementNodeId: indexes.placementNodeId ?? '',
    parentNodeId: indexes.parentNodeId ?? '',
    serialId: indexes.serialId ?? '',
    positionId: indexes.positionId ?? '',
    genealogyFromNodeIdentity: indexes.genealogyFromNodeIdentity ?? '',
    activeFrom: indexes.activeFrom ?? 0,
    activeThrough: indexes.activeThrough ?? Number.MAX_SAFE_INTEGER,
    payloadJson: JSON.stringify(value),
  };
}

/** Store the complete core record under its family-qualified key without changing its payload or digest. */
export function inventoryOnceCatalogRecordFact(
  record: InventoryCatalogRecord
): InventoryOnceStateFact {
  return inventoryOnceStateFact(Kind.CatalogRecord, inventoryCatalogKeyIdentity(record), record);
}

/** Keep Mongo and SQLite bucket cursors in the core's UTF-16 identity order, including non-BMP text. */
export function inventoryOnceCatalogRevisionCursorKey(revisionId: string): string {
  let key = '';
  for (let index = 0; index < revisionId.length; index++)
    key += revisionId.charCodeAt(index).toString(16).padStart(4, '0');
  return key;
}

/** Store only memberships supplied by core; active pointers produce no revision-index rows. */
export function inventoryOnceCatalogIndexFacts(
  record: InventoryCatalogRecord
): readonly InventoryOnceStateFact[] {
  return inventoryCatalogRecordIndexMemberships(record).map(/** Map each selected membership to its exact retained identity. */ (membership) => {
    /** The bucket uses its exact owner; the ASCII suffix keeps database sorting equal to core identity sorting. */
    const bucket = JSON.stringify([membership.index, membership.id]);
    return inventoryOnceStateFact(
      Kind.CatalogIndex,
      bucket + ':' + inventoryOnceCatalogRevisionCursorKey(record.id),
      { kind: record.kind, id: record.id }
    );
  });
}

/** Store one core-owned current position and its exact positive-layer start. */
export function inventoryOncePositionFact(
  id: string,
  value: InventoryOnceIndexedPosition
): InventoryOnceStateFact {
  return inventoryOnceStateFact(Kind.Position, id, value, {
    itemId: value.position.key.itemId,
    itemRevisionId: value.position.key.itemRevisionId,
    placementNodeId: value.position.key.placementNodeId ?? '',
    serialId: value.position.key.serialId ?? '',
  });
}

/** Index only unresolved stock, using the existing placement index for last-known locations. */
export function inventoryOnceWhereaboutsPositionFact(id: string, value: InventoryOnceIndexedPosition): InventoryOnceStateFact {
  const { position } = value;
  return inventoryOnceStateFact(Kind.WhereaboutsPosition, id, value, {
    itemId: position.key.itemId,
    itemRevisionId: position.key.itemRevisionId,
    serialId: position.key.serialId ?? '',
    placementNodeId: position.key.lastPlacementNodeId ?? '',
  });
}

/** Store one direct edge; descendant paths are always read through parent indexes. */
export function inventoryOncePlacementFact(
  value: InventoryPlacementRelation
): InventoryOnceStateFact {
  return inventoryOnceStateFact(Kind.Placement, value.nodeId, value, {
    placementNodeId: value.nodeId,
    parentNodeId: value.parentNodeId,
  });
}

/** Store core relations unchanged during full-world indexing and native transformation publication. */
export function inventoryOnceTraceabilityFact(
  relation: InventoryTraceabilityRelation
): InventoryOnceStateFact {
  return inventoryOnceStateFact(
    Kind.TraceabilityRelation,
    inventoryTraceabilityRelationIdentity(relation.kind, relation.from, relation.to),
    relation,
    {
      /** Only genealogy edges enter this exact source-node lookup; lot identities include their item. */
      genealogyFromNodeIdentity:
        relation.kind === InventoryTraceabilityRelationKind.Genealogy
          ? inventoryTraceabilityNodeIdentity(relation.from)
          : '',
    }
  );
}

/** Keep one current dependency ID in the existing item-revision database index. */
function inventoryOnceRevisionDependencyFact(
  kind:
    | Kind.ReservationRevisionDependency
    | Kind.CountRevisionDependency
    | Kind.TransferRevisionDependency,
  itemRevisionId: string,
  entityId: string
): InventoryOnceStateFact {
  return inventoryOnceStateFact(kind, JSON.stringify([itemRevisionId, entityId]), entityId, {
    itemRevisionId,
  });
}

/** Publish a current count and its open-revision membership together during either write route. */
export function inventoryOnceCountFacts(count: InventoryCount): readonly InventoryOnceStateFact[] {
  /** Core's membership result also supplies the unchanged open-count database bound. */
  const itemRevisionIds = inventoryCountRevisionDependencyKeys(count);
  const facts = [
    inventoryOnceStateFact(Kind.Count, count.countId, count, {
      /** Item whose open counts can affect stock commands. */
      itemId: count.selector.itemId,
      /** Frozen physical definition counted by this row. */
      itemRevisionId: count.itemRevisionId,
      /** Only started or observed counts remain in the open-count index. */
      activeThrough: itemRevisionIds.length > 0 ? Number.MAX_SAFE_INTEGER : 0,
    }),
  ];
  for (const itemRevisionId of itemRevisionIds) {
    facts.push(
      inventoryOnceRevisionDependencyFact(
        Kind.CountRevisionDependency,
        itemRevisionId,
        count.countId
      )
    );
  }
  return facts;
}

/** Publish one current transfer and each distinct unfinished source-revision membership together. */
export function inventoryOnceTransferFacts(
  transfer: InventoryTransfer
): readonly InventoryOnceStateFact[] {
  const facts = [inventoryOnceStateFact(Kind.Transfer, transfer.transferId, transfer)];
  // Core owns both unfinished status and distinct retained source-line revisions.
  for (const itemRevisionId of inventoryTransferRevisionDependencyKeys(transfer)) {
    facts.push(
      inventoryOnceRevisionDependencyFact(
        Kind.TransferRevisionDependency,
        itemRevisionId,
        transfer.transferId
      )
    );
  }
  return facts;
}

/** Mark a complete interval index, including an empty native genesis, in the same publication plan. */
export function inventoryOnceReservationIndexVersionFact(): InventoryOnceStateFact {
  return inventoryOnceStateFact(Kind.ReservationIndexVersion, 'current', 1);
}

/** Store one unchanged core lifecycle operation under its immutable retry identity. */
export function inventoryOnceReservationOperationFact(
  operation: InventoryReservationOperation
): InventoryOnceStateFact {
  return inventoryOnceStateFact(Kind.ReservationOperation, operation.operationId, operation, {
    itemId: operation.reservationAfter.selector.itemId,
    itemRevisionId: operation.reservationAfter.itemRevisionId,
  });
}

/** Retain the complete current claim alongside its immutable lifecycle and temporal index evidence. */
export function inventoryOnceReservationFacts(
  value: InventoryReservation
): readonly InventoryOnceStateFact[] {
  const facts = [
    inventoryOnceStateFact(Kind.Reservation, value.reservationId, value, {
      itemId: value.selector.itemId,
      itemRevisionId: value.itemRevisionId,
      activeFrom: value.createdAtEpochMs,
      activeThrough: Math.min(
        value.expiresAtEpochMs ?? Number.MAX_VALUE,
        value.status === InventoryReservationStatus.Active
          ? Number.MAX_VALUE
          : value.statusAtEpochMs ?? 0
      ),
    }),
  ];
  // Core retains raw-Active claims regardless of elapsed expiry.
  for (const itemRevisionId of inventoryReservationRevisionDependencyKeys(value)) {
    facts.push(
      inventoryOnceRevisionDependencyFact(
        Kind.ReservationRevisionDependency,
        itemRevisionId,
        value.reservationId
      )
    );
  }
  return facts;
}

/** Enumerate a deliberate canonical materialization into independent database facts. */
function worldFacts(world: InventoryWorldState, extraFacts?: InventoryOnceExtraWorldFacts): Map<string, InventoryOnceStateFact> {
  const facts = new Map<string, InventoryOnceStateFact>();
  const add = /** Resolve add from the selected document evidence. */ (fact: InventoryOnceStateFact): void => {
    facts.set(JSON.stringify([fact.recordKind, fact.recordKey]), fact);
  };
  // Full snapshots enter here only during explicit world indexing; normal catalogue writes use touched core records.
  for (const record of inventoryCatalogRecordsFromSnapshot(world.catalog)) {
    add(inventoryOnceCatalogRecordFact(record));
    for (const membership of inventoryOnceCatalogIndexFacts(record)) add(membership);
  }
  for (const [id, position] of Object.entries(world.projection.positions)) {
    const start = world.projection.positiveLayerStartedAtEpochMsByPositionId[id];
    const value = { position, ...(start === undefined ? {} : { layerStartedAtEpochMs: start }) };
    add(inventoryOncePositionFact(id, value));
    if (position.key.whereaboutsId !== undefined) add(inventoryOnceWhereaboutsPositionFact(id, value));
  }
  for (const value of Object.values(world.projection.placement.relationByNodeId))
    add(inventoryOncePlacementFact(value));
  for (const [id, value] of Object.entries(world.projection.placementNodes)) {
    add(
      inventoryOnceStateFact(Kind.PlacementDefinition, id, value, {
        placementNodeId: id,
        itemId: value.definition.embodiedBy?.itemId ?? '',
        serialId: value.definition.embodiedBy?.serialId ?? '',
      })
    );
  }
  // Lifetime metadata evidence is retained independently of whether the current placement definition is live.
  for (const [nodeId, eventId] of Object.entries(
    world.projection.placementNodeRootEventIdByNodeId
  )) {
    add(
      inventoryOnceStateFact(Kind.PlacementDefinitionRoot, nodeId, eventId, {
        placementNodeId: nodeId,
      })
    );
  }
  for (const [serialIdentity, nodeId] of Object.entries(
    world.projection.placementNodeIdByEmbodiedSerialIdentity
  )) {
    add(
      inventoryOnceStateFact(Kind.PlacementEmbodimentBinding, serialIdentity, nodeId, {
        placementNodeId: nodeId,
      })
    );
  }
  // Preserve the core's current relation values so native admission needs only exact rows and outgoing edges.
  for (const relation of Object.values(world.projection.traceability.relations))
    add(inventoryOnceTraceabilityFact(relation));
  for (const [id, value] of Object.entries(world.projection.lots)) {
    add(inventoryOnceStateFact(Kind.Lot, id, value, { itemId: value.definition.itemId }));
  }
  // Keep the original event even when a lot no longer has a current definition.
  for (const [id, eventId] of Object.entries(world.projection.lotRootEventIdByIdentity)) {
    add(inventoryOnceStateFact(Kind.LotRoot, id, eventId));
  }
  for (const value of Object.values(world.reservations.reservations)) {
    for (const fact of inventoryOnceReservationFacts(value)) add(fact);
  }
  for (const operation of Object.values(world.reservations.operations))
    add(inventoryOnceReservationOperationFact(operation));
  /** Resolve each immutable item revision's declared dimensions once for this deliberate full-world publication. */
  const qualifiedDimensionIdsByRevision = new Map<string, readonly string[]>();
  for (const item of world.catalog.itemRevisions) {
    qualifiedDimensionIdsByRevision.set(
      item.revisionId,
      item.qualifiedDimensions.map(/** Map each selected dimension to its exact retained identity. */ (dimension) => dimension.dimensionId)
    );
  }
  // Explicit materialization builds historical interval postings; ordinary queries never enumerate this book.
  const reservationTrees = inventoryOnceReservationTrees(
    Object.values(world.reservations.operations),
    /** Resolve the selected typed input for this indexed operation. */
    (itemRevisionId) => {
      const dimensionIds = qualifiedDimensionIdsByRevision.get(itemRevisionId);
      if (dimensionIds === undefined)
        throw new Error(
          'InventoryOnce reservation item revision is missing from the published catalogue.'
        );
      return dimensionIds;
    }
  );
  add(inventoryOnceReservationIndexVersionFact());
  for (const operation of reservationTrees.currentOperations) {
    add(
      inventoryOnceStateFact(Kind.ReservationCurrentOperation, operation.reservationId, operation)
    );
  }
  for (const interval of reservationTrees.intervals) {
    add(inventoryOnceStateFact(Kind.ReservationIndexInterval, interval.operationId, interval));
  }
  for (const root of reservationTrees.roots)
    add(inventoryOnceStateFact(Kind.ReservationIndexRoot, root.indexKey, root));
  for (const node of reservationTrees.nodes) {
    add(
      inventoryOnceStateFact(
        Kind.ReservationIndexNode,
        inventoryOnceReservationNodeKey(node.indexKey, node.operationId),
        node
      )
    );
  }
  for (const transfer of Object.values(world.projection.transfers)) {
    for (const fact of inventoryOnceTransferFacts(transfer)) add(fact);
  }
  for (const count of Object.values(world.counts.counts)) {
    for (const fact of inventoryOnceCountFacts(count)) add(fact);
  }
  // Retain every lifecycle operation so an old count retry still checks its original intent.
  for (const [id, operation] of Object.entries(world.counts.operations)) {
    add(inventoryOnceStateFact(Kind.CountOperation, id, operation));
  }
  if (extraFacts) for (const fact of extraFacts(world)) add(fact);
  return facts;
}

/** Increment/decrement keyed row commitments; this is storage hashing, not stock arithmetic. */
function changeAggregate(
  aggregate: StateAggregate,
  fact: InventoryOnceStateFact,
  sign: 1 | -1
): StateAggregate {
  if (!fact.present) return aggregate;
  const leaf = JSON.stringify([fact.recordKind, fact.recordKey, fact.payloadJson]);
  const update = /** Resolve update from the selected document evidence. */ (old: string, domain: string): string => {
    const value =
      BigInt(old) + BigInt(sign) * BigInt('0x' + inventoryOnceDurableDigest(domain + leaf));
    return (((value % MODULUS) + MODULUS) % MODULUS).toString();
  };
  return {
    count: aggregate.count + sign,
    first: update(aggregate.first, 'inventory-state:first:'),
    second: update(aggregate.second, 'inventory-state:second:'),
  };
}

/** Freeze only changed rows and advance their authenticated storage aggregates. */
export function inventoryOnceStatePlan(
  before: readonly InventoryOnceStateFact[],
  after: readonly InventoryOnceStateFact[],
  roots: InventoryOnceStateRoots
): InventoryOnceStatePlan {
  const old = new Map(before.map(/** Map each selected row to its exact retained identity. */ (row) => [JSON.stringify([row.recordKind, row.recordKey]), row]));
  const next = new Map(after.map(/** Map each selected row to its exact retained identity. */ (row) => [JSON.stringify([row.recordKind, row.recordKey]), row]));
  const rows: InventoryOnceStateFact[] = [];
  let position = roots.position;
  let placement = roots.placement;
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const previous = old.get(key);
    const value = next.get(key);
    if (JSON.stringify(previous) === JSON.stringify(value)) continue;
    const row = value ?? { ...previous!, present: false, payloadJson: '' };
    rows.push(row);
    if (row.recordKind === Kind.Position) {
      if (previous) position = changeAggregate(position, previous, -1);
      if (value) position = changeAggregate(position, value, 1);
    }
    if (row.recordKind === Kind.Placement) {
      if (previous) placement = changeAggregate(placement, previous, -1);
      if (value) placement = changeAggregate(placement, value, 1);
    }
  }
  rows.sort(compareStateFactIdentity);
  return { rows, roots: { position, placement } };
}

/** Compare repair keys in the same locale-independent order on every writer. */
function compareStateFactIdentity(left: InventoryOnceStateFact, right: InventoryOnceStateFact): number {
  return compareInventoryIdentityText(left.recordKind, right.recordKind) ||
    compareInventoryIdentityText(left.recordKey, right.recordKey);
}

/** Pure host facts produced from either side of a canonical world comparison. */
export type InventoryOnceExtraWorldFacts = (world: InventoryWorldState) => readonly InventoryOnceStateFact[];

/** Canonical operations already carry a full core result; persist only facts that changed. */
export function inventoryOnceStatePlanFromWorlds(
  before: InventoryWorldState | undefined,
  after: InventoryWorldState,
  roots: InventoryOnceStateRoots,
  extraFacts?: InventoryOnceExtraWorldFacts
): InventoryOnceStatePlan {
  /** Canonical snapshots know interval membership, but not the current incremental AVL shape. */
  const previous = before ? [...worldFacts(before, extraFacts).values()] : [];
  const current = [...worldFacts(after, extraFacts).values()];
  const plan = inventoryOnceStatePlan(previous, current, roots);
  /** Explicit materialization rewrites indexes and new lifetime metadata even when a synthetic before world contains them. */
  const rows = new Map(
    plan.rows.map(/** Map each selected fact to its exact retained identity. */ (fact) => [JSON.stringify([fact.recordKind, fact.recordKey]), fact])
  );
  for (const fact of current) {
    if (
      fact.recordKind === Kind.ReservationIndexNode ||
      fact.recordKind === Kind.ReservationIndexRoot ||
      fact.recordKind === Kind.ReservationIndexInterval ||
      fact.recordKind === Kind.ReservationCurrentOperation ||
      fact.recordKind === Kind.ReservationIndexVersion ||
      fact.recordKind === Kind.PlacementDefinitionRoot ||
      fact.recordKind === Kind.PlacementEmbodimentBinding ||
      fact.recordKind === Kind.Transfer ||
      fact.recordKind === Kind.ReservationRevisionDependency ||
      fact.recordKind === Kind.CountRevisionDependency ||
      fact.recordKind === Kind.TransferRevisionDependency
    ) {
      rows.set(JSON.stringify([fact.recordKind, fact.recordKey]), fact);
    }
  }
  return {
    rows: [...rows.values()].sort(compareStateFactIdentity),
    roots: plan.roots,
  };
}

/** Indexed current facts repaired only after the same durable head publishes them. */
export class InventoryOnceIndexedState {
  /** Bind deterministic current facts to one database namespace. */
  constructor(
    private readonly documents: InventoryOnceAtomicDocumentPort,
    private readonly namespaceId: string
  ) {}

  /** Exact observations, including absent rows, owned by a single optimistic attempt. */
  private selected?: Map<string, InventoryOnceAtomicDocument | undefined>;

  /** Keep position observations independent of the metadata and claim lookup budget. */
  private positions?: Map<string, InventoryOnceAtomicDocument>;

  /** Reports keep a single page. Commands reuse each selected predecessor through publication. */
  private command = false;

  /** Share at most one page of raw keys between callers that opened exactly the same repaired revision. */
  private recent?: {
    /** Each change of published revision drops both hits and misses. */
    readonly revision: number;
    /** Read-only port rows, never decoded customer objects or open queries. */
    readonly rows: Map<string, InventoryOnceAtomicDocument | undefined>;
  };

  /** Each attempt keeps its own pending requests. Publication still compares durable row revisions. */
  planningState(command = false, revision?: number): InventoryOnceIndexedState {
    const scope = new InventoryOnceIndexedState(this.documents, this.namespaceId);
    scope.command = command;
    if (revision !== undefined) {
      if (this.recent?.revision !== revision) this.recent = { revision, rows: new Map() };
      scope.recent = this.recent;
    }
    scope.selected = new Map();
    scope.positions = new Map();
    return scope;
  }

  /** Keep broad report scans bounded without evicting an in-flight command’s inputs. */
  private remember(id: string, row: InventoryOnceAtomicDocument | undefined): void {
    // Every pool must establish interval coverage. Keep its singleton even after a large catalogue page.
    if (this.selected && (this.command || this.selected.size < INVENTORY_STATE_PAGE_SIZE ||
        row?.recordKind === Kind.ReservationIndexVersion)) this.selected.set(id, row);
    // The durable index never deletes an identity. A miss is valid for the opening cut.
    // A concurrent repair can already be exposing newer rows. Those must never enter this cut.
    const recent = this.recent;
    if (recent && recent.rows.size < INVENTORY_STATE_PAGE_SIZE &&
        (!row || (typeof row.revision === 'number' && row.revision <= recent.revision &&
          typeof row.payloadJson === 'string' && row.payloadJson.length <= 8192)))
      recent.rows.set(id, row);
  }

  /** Coalesce concurrent key lookups from independent pools on one planning fence. */
  private pending?: {
    /** Unique durable identities in request order. */
    readonly ids: Set<string>;
    /** Resolve all requested slots, including absent keys. */
    readonly result: Promise<ReadonlyMap<string, InventoryOnceAtomicDocument | undefined>>;
  };

  /** Never merge observations belonging to separate commands or repair stages. */
  private async batch(ids: readonly string[]) {
    const selected = this.selected;
    if (!ids.length) return [];
    if (!selected) {
      if (ids.length === 1) return [await this.documents.read(INVENTORY_ONCE_STATE_RECORD_FAMILY, ids[0]!)];
      const rows = await this.documents.readMany(INVENTORY_ONCE_STATE_RECORD_FAMILY, ids);
      if (rows.length !== ids.length) throw new Error('InventoryOnce indexed state batch lost requested key slots.');
      return rows;
    }
    const missing: string[] = [];
    const recent = this.recent?.rows;
    for (const id of ids) {
      if (selected.has(id) || this.positions?.has(id)) continue;
      if (recent?.has(id)) selected.set(id, recent.get(id));
      else missing.push(id);
    }
    if (!missing.length) return ids.map(/** Restore each known slot. */ id => this.positions?.get(id) ?? selected.get(id));
    if (!this.pending) {
      const queued = new Set<string>();
      this.pending = { ids: queued, result: Promise.resolve().then(/** Flush one bounded wave of pool lookups. */ async () => {
        delete this.pending;
        const keys = [...queued];
        const loaded = new Map<string, InventoryOnceAtomicDocument | undefined>();
        for (let offset = 0; offset < keys.length; offset += INVENTORY_STATE_PAGE_SIZE) {
          const part = keys.slice(offset, offset + INVENTORY_STATE_PAGE_SIZE);
          const rows = part.length === 1
            ? [await this.documents.read(INVENTORY_ONCE_STATE_RECORD_FAMILY, part[0]!)]
            : await this.documents.readMany(INVENTORY_ONCE_STATE_RECORD_FAMILY, part);
          if (rows.length !== part.length) throw new Error('InventoryOnce indexed state batch lost requested key slots.');
          for (let i = 0; i < part.length; i++) {
            loaded.set(part[i]!, rows[i]);
            this.remember(part[i]!, rows[i]);
          }
        }
        return loaded;
      }) };
    }
    for (const id of missing) this.pending.ids.add(id);
    const loaded = await this.pending.result;
    return ids.map(/** Restore the original order and duplicates. */ id => this.positions?.get(id) ?? (selected.has(id) ? selected.get(id) : loaded.get(id)));
  }

  /** Register the single private current-fact class. */
  async ensureSchema(): Promise<void> {
    await this.documents.ensureClass(
      INVENTORY_ONCE_STATE_RECORD_FAMILY,
      InventoryOnceStateRecordFields
    );
  }

  /** Derive exact identities without scans or sequence-dependent lookup. */
  private objectId(kind: string, key: string): string {
    return inventoryOnceDurableObjectId(
      JSON.stringify(['inventoryonce:state', this.namespaceId, kind, key])
    );
  }

  /** Apply the same stored identity and tombstone checks to exact single and batch reads. */
  private factFromDocument(
    kind: string,
    key: string,
    raw: InventoryOnceAtomicDocument | undefined
  ): InventoryOnceStateFact | undefined {
    if (!raw) return undefined;
    const row = decodeInventoryOnceStateRecord(raw);
    if (row.namespaceId !== this.namespaceId || row.recordKind !== kind || row.recordKey !== key) {
      throw new Error('InventoryOnce indexed state identity mismatch.');
    }
    if (!row.present) return undefined;
    const { namespaceId: _namespaceId, revision: _revision, ...fact } = row;
    return fact;
  }

  /** Get one claim, current interval and optional retry identity in one ordered request. */
  async reservationFacts(id: string, operationId?: string) {
    const keys = [this.objectId(Kind.Reservation, id), this.objectId(Kind.ReservationCurrentOperation, id)];
    if (operationId !== undefined) keys.push(this.objectId(Kind.ReservationOperation, operationId));
    const rows = await this.batch(keys);
    return [
      this.factFromDocument(Kind.Reservation, id, rows[0]),
      this.factFromDocument(Kind.ReservationCurrentOperation, id, rows[1]),
      operationId === undefined ? undefined : this.factFromDocument(Kind.ReservationOperation, operationId, rows[2]),
    ] as const;
  }

  /** Fetch the current count and its retry key together, retaining missing slots in request order. */
  async countPair(countId: string, operationId: string) {
    const rows = await this.batch([
      this.objectId(Kind.Count, countId),
      this.objectId(Kind.CountOperation, operationId),
    ]);
    return [
      this.factFromDocument(Kind.Count, countId, rows[0]),
      this.factFromDocument(Kind.CountOperation, operationId, rows[1]),
    ] as const;
  }

  /** Read one current fact by exact native identity. */
  async fact(kind: string, key: string): Promise<InventoryOnceStateFact | undefined> {
    const id = this.objectId(kind, key);
    if (this.selected?.has(id)) return this.factFromDocument(kind, key, this.selected.get(id));
    const raw = this.selected ? (await this.batch([id]))[0]
      : await this.documents.read(INVENTORY_ONCE_STATE_RECORD_FAMILY, id);
    return this.factFromDocument(kind, key, raw);
  }

  /** Read exact hashed row keys in bounded batches, preserving order, duplicates and missing entries. */
  async factsByKeys(
    kind: string,
    keys: readonly string[]
  ): Promise<readonly (InventoryOnceStateFact | undefined)[]> {
    /** Keep each requested slot even when its row is absent or has a retained deletion marker. */
    const facts: (InventoryOnceStateFact | undefined)[] = [];
    for (let offset = 0; offset < keys.length; offset += INVENTORY_STATE_PAGE_SIZE) {
      const batchKeys = keys.slice(offset, offset + INVENTORY_STATE_PAGE_SIZE);
      const objectIds = batchKeys.map(/** Map each selected key to its exact retained identity. */ (key) => this.objectId(kind, key));
      const rows = await this.batch(objectIds);
      for (let index = 0; index < batchKeys.length; index++) {
        facts.push(this.factFromDocument(kind, batchKeys[index]!, rows[index]));
      }
    }
    return facts;
  }

  /** Decode one current core value; the persisted immutable plan supplied this value. */
  async value<T>(kind: string, key: string): Promise<T | undefined> {
    const row = await this.fact(kind, key);
    return row ? (JSON.parse(row.payloadJson) as T) : undefined;
  }

  /** A capped port may return fewer rows even when a successor exists. */
  pageEnded(length: number, limit = INVENTORY_STATE_PAGE_SIZE): boolean {
    return !length || (this.documents.fillsPages === true && length < limit);
  }

  /** Share repeated carrier and pool lookups only inside one fenced read or command.
   * Keep one page of small selections in total, counting misses to bound negative queries too.
   */
  private selections?: Map<string, readonly InventoryOnceStateFact[]>;
  /** Number of retained rows or empty selections at the current cut. */
  private selectionSize = 0;

  /** Return one bounded indexed page, with an optional smaller caller limit. */
  async page(
    input: Omit<InventoryOnceStateRecordQuery, 'namespaceId' | 'limit'> & {
      /** Maximum number of selected durable rows. */
      readonly limit?: number;
    }
  ): Promise<readonly InventoryOnceStateFact[]> {
    // Only the first page can be requested repeatedly by independent pool planners.
    const key = this.selected && !input.afterKey &&
      (input.recordKind === Kind.Position || input.recordKind === Kind.Placement)
      ? JSON.stringify(input) : undefined;
    const cached = key && this.selections?.get(key);
    if (cached) return cached;
    const rows = await this.documents.readStateRecords({
      ...input,
      namespaceId: this.namespaceId,
      limit: input.limit ?? INVENTORY_STATE_PAGE_SIZE,
    });
    const facts = rows.map(/** Map each selected raw to its exact retained identity. */ (raw) => {
      const row = decodeInventoryOnceStateRecord(raw);
      if (
        row.namespaceId !== this.namespaceId ||
        row.recordKind !== input.recordKind ||
        !row.present
      ) {
        throw new Error('InventoryOnce state page escaped its requested scope.');
      }
      if (row.recordKind === Kind.Position) {
        if (this.positions && (this.command || this.positions.size < INVENTORY_STATE_PAGE_SIZE))
          this.positions.set(this.objectId(row.recordKind, row.recordKey), raw);
      } else if (this.selected && (this.command || this.selected.size < INVENTORY_STATE_PAGE_SIZE)) {
        this.remember(this.objectId(row.recordKind, row.recordKey), raw);
      }
      const { namespaceId: _namespaceId, revision: _revision, ...fact } = row;
      return fact;
    });
    if (key && key.length <= 8192 && this.selectionSize + Math.max(1, facts.length) <= INVENTORY_STATE_PAGE_SIZE &&
        facts.every(/** Keep oversized payloads out of the report cache. */ row => row.payloadJson.length <= 8192)) {
      this.selections ??= new Map();
      this.selections.set(key, facts);
      this.selectionSize += Math.max(1, facts.length);
    }
    return facts;
  }

  /** Stream a selected index through bounded pages, without a world snapshot. */
  async facts(
    input: Omit<InventoryOnceStateRecordQuery, 'namespaceId' | 'limit' | 'afterKey'>
  ): Promise<readonly InventoryOnceStateFact[]> {
    const { itemId, itemRevisionIds, ...scope } = input;
    if (!this.selected || input.recordKind !== Kind.Position || !itemId || !itemRevisionIds?.length || input.itemIds)
      return this.scan(input);
    // Revision ids each identify exactly one item. Merge only identical remaining predicates.
    const key = JSON.stringify(scope);
    this.positionGroups ??= new Map();
    const groups = this.positionGroups;
    let group = groups.get(key);
    if (!group) {
      const items = new Set<string>();
      const revisions = new Set<string>();
      group = { items, revisions, result: Promise.resolve().then(/** Split the selected rows by immutable revision. */ async () => {
        groups.delete(key);
        const rows = await this.scan({ ...scope, ...(items.size === 1 ? { itemId } : { itemIds: [...items] }), itemRevisionIds: [...revisions] });
        const byRevision = new Map<string, InventoryOnceStateFact[]>();
        for (const row of rows) {
          const bucket = byRevision.get(row.itemRevisionId);
          if (bucket) bucket.push(row);
          else byRevision.set(row.itemRevisionId, [row]);
        }
        return byRevision;
      }) };
      groups.set(key, group);
    }
    group.items.add(itemId);
    for (const id of itemRevisionIds) group.revisions.add(id);
    const byRevision = await group.result;
    const selected = new Set(itemRevisionIds);
    const facts = [...selected].flatMap(/** Keep only the caller's item and revisions. */ id =>
      (byRevision.get(id) ?? []).filter(/** Reject a selector pairing a revision with a different item. */ row => row.itemId === itemId));
    // One revision already follows the scan. Several must be merged back into the order an uncaptured read returns.
    return selected.size === 1 ? facts
      : facts.sort(/** Match the port's record-key order. */ (left, right) => compareInventoryIdentityText(left.recordKey, right.recordKey));
  }

  /** Concurrent position selectors pending the current planning wave. */
  private positionGroups?: Map<string, {
    /** Union of item postings. */
    readonly items: Set<string>;
    /** Revision identities for this scope. */
    readonly revisions: Set<string>;
    /** Shared rows partitioned before allocation. */
    readonly result: Promise<Map<string, InventoryOnceStateFact[]>>;
  }>;

  /** Drain all pages, including short pages with successors. */
  private async scan(input: Omit<InventoryOnceStateRecordQuery, 'namespaceId' | 'limit' | 'afterKey'>) {
    const result: InventoryOnceStateFact[] = [];
    let afterKey: string | undefined;
    while (true) {
      const page = await this.page({ ...input, ...(afterKey === undefined ? {} : { afterKey }) });
      for (const row of page) result.push(row);
      if (this.pageEnded(page.length)) return result;
      afterKey = page[page.length - 1]!.recordKey;
    }
  }

  /** Apply a committed repair plan idempotently; old repairs never overwrite newer rows. */
  async apply(plan: InventoryOnceStatePlan, revision: number): Promise<void> {
    for (let offset = 0; offset < plan.rows.length; offset += 32) {
      const batch = plan.rows.slice(offset, offset + 32);
      const ids = batch.map(/** Map each selected row to its exact retained identity. */ (row) => this.objectId(row.recordKind, row.recordKey));
      const existing = await this.batch(ids);
      await Promise.all(batch.map(/** Project the selected row for this bounded operation. */ (row, i) => this.write(row, revision, ids[i]!, existing[i])));
    }
  }

  /** Replace one exact current row using its published revision as the CAS fence. */
  private async write(
    fact: InventoryOnceStateFact,
    revision: number,
    objectId: string,
    observed: InventoryOnceAtomicDocument | undefined
  ): Promise<void> {
    // Ordinary rows pay only for their actual indexes. Interval comparisons need both endpoints.
    const document: InventoryOnceAtomicDocument = {
      ...compactInventoryRepairFact(fact),
      ...inventoryOnceStockIndexFields(fact),
      ...(!kindsWithoutInterval.has(fact.recordKind) &&
        { activeFrom: fact.activeFrom, activeThrough: fact.activeThrough }),
      namespaceId: this.namespaceId,
      revision,
    };
    let previousRaw = observed;
    while (true) {
      if (previousRaw === undefined) {
        const created = await this.documents.create(
          INVENTORY_ONCE_STATE_RECORD_FAMILY,
          objectId,
          document
        );
        if (created === InventoryOnceAtomicCreateResult.Created) return;
      } else {
        const previous = decodeInventoryOnceStateRecord(previousRaw);
        if (
          previous.namespaceId !== this.namespaceId ||
          previous.recordKind !== fact.recordKind ||
          previous.recordKey !== fact.recordKey
        ) {
          throw new Error('InventoryOnce state repair identity mismatch.');
        }
        if (previous.revision > revision) return;
        if (previous.revision === revision) {
          if (
            JSON.stringify(previous) !==
            JSON.stringify(decodeInventoryOnceStateRecord(document))
          ) {
            throw new Error(
              'InventoryOnce same-revision state repair disagrees with its immutable plan.'
            );
          }
          return;
        }
        // CAS patches fields in place. Clear a retired lookup even if the new sparse row omits it.
        const patch: Record<string, InventoryOnceAtomicScalar> = { revision };
        for (const [key, value] of Object.entries(document))
          if (previousRaw[key] !== value) patch[key] = value;
        for (const key of Object.keys(previousRaw)) {
          if (document[key] !== undefined || key === 'objectId') continue;
          const reset = key === 'activeThrough' ? Number.MAX_SAFE_INTEGER : key === 'activeFrom' ? 0
            : key === 'hasUseBy' || key === 'activeHolder' ? false : '';
          if (previousRaw[key] !== reset) patch[key] = reset;
        }
        if (await this.documents.compareAndSet(
          INVENTORY_ONCE_STATE_RECORD_FAMILY, objectId, { revision: previous.revision }, patch
        )) return;
      }
      // Only an actual competing create or CAS loss needs another point read.
      previousRaw = await this.documents.read(INVENTORY_ONCE_STATE_RECORD_FAMILY, objectId);
    }
  }
}
