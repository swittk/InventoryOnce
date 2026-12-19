import {
  InventoryReservationStatus,
  type InventoryReservationOperation,
} from '../kernel.js';
import {
  inventoryReservationIndexKeys,
  inventoryReservationExactEvidencePostings,
  type InventoryReservationExactAllocationEvidence,
  type InventoryReservationQualifiedDimensionsForRevision,
} from '../storage-api.js';

/** One active lifecycle version and the exact core posting keys that own it. */
export interface InventoryOnceReservationInterval {
  /** Immutable lifecycle evidence retained under its operation identity. */
  readonly operationId: string;
  /** Claim whose next lifecycle operation closes this interval. */
  readonly reservationId: string;
  /** Core-assigned order used before residual matching if more than one candidate version is encountered. */
  readonly lifecycleSequence: number;
  /** Inclusive occurrence boundary, including negative safe-integer epochs. */
  readonly from: number;
  /** Exclusive occurrence boundary; null means that the interval has no end. */
  readonly until: number | null;
  /** Core-owned selector postings; the application never derives selector semantics. */
  readonly indexKeys: readonly string[];
}

/** One private physical AVL node, read through the database objectId index. */
export interface InventoryOnceReservationTreeNode {
  /** Core selector posting whose independent tree contains this node. */
  readonly indexKey: string;
  /** Immutable lifecycle operation, also the stable node identity within its tree. */
  readonly operationId: string;
  /** Claim identity used to verify the immutable operation returned by a later exact read. */
  readonly reservationId: string;
  /** Core-assigned lifecycle order used before combining selected exact holds. */
  readonly lifecycleSequence: number;
  /** One core-produced exact hold on exact posting nodes; other posting kinds omit this payload. */
  readonly exactEvidence?: InventoryReservationExactAllocationEvidence;
  /** Inclusive occurrence boundary for this lifecycle version. */
  readonly from: number;
  /** Exclusive occurrence boundary; null is unbounded and survives JSON without rounding. */
  readonly until: number | null;
  /** Left child operation, or null when this subtree has no earlier start. */
  readonly leftOperationId: string | null;
  /** Right child operation, or null when this subtree has no later start. */
  readonly rightOperationId: string | null;
  /** AVL height, maintained only along changed ancestor paths. */
  readonly height: number;
  /** Physical subtree size used to choose the smallest core key group. */
  readonly size: number;
  /** Latest exclusive end in this subtree; null means at least one interval is unbounded. */
  readonly latestUntil: number | null;
}

/** Small exact posting root; historical claim rows never need enumeration to find it. */
export interface InventoryOnceReservationTreeRoot {
  /** Core selector posting represented by this tree. */
  readonly indexKey: string;
  /** Root operation identity; the native row key also includes indexKey. */
  readonly operationId: string;
  /** Total nodes under this root, used only for choosing a physical access path. */
  readonly size: number;
  /** Latest exclusive end for the entire posting; null means it contains an unbounded interval. */
  readonly latestUntil: number | null;
}

/** Publish one authoritative posting summary, for both incremental and complete indexes. */
export function inventoryOnceReservationTreeRoot(node: InventoryOnceReservationTreeNode): InventoryOnceReservationTreeRoot {
  return { indexKey: node.indexKey, operationId: node.operationId, size: node.size, latestUntil: node.latestUntil };
}

/** Complete physical rows produced only when an explicit full world is indexed. */
export interface InventoryOnceReservationTrees {
  /** Exact physical root for each core selector posting. */
  readonly roots: readonly InventoryOnceReservationTreeRoot[];
  /** All historical active intervals, already closed by their next lifecycle version. */
  readonly nodes: readonly InventoryOnceReservationTreeNode[];
  /** Exact latest operation for every claim, including terminal versions. */
  readonly currentOperations: readonly InventoryReservationOperation[];
  /** Compact core posting memberships retained separately from larger operation payloads. */
  readonly intervals: readonly InventoryOnceReservationInterval[];
}

/** Use the same stable tie-break as the core reference index for simultaneous transitions. */
export function compareInventoryOnceReservationIntervals(
  left: Pick<InventoryOnceReservationInterval, 'from' | 'operationId'>,
  right: Pick<InventoryOnceReservationInterval, 'from' | 'operationId'>
): number {
  if (left.from !== right.from) return left.from < right.from ? -1 : 1;
  return left.operationId < right.operationId ? -1 : left.operationId > right.operationId ? 1 : 0;
}

/** Keep the complete signed safe-integer epoch domain; absence never becomes a finite sentinel. */
export function inventoryOnceReservationInterval(
  operation: InventoryReservationOperation,
  qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision,
  nextChangedAtEpochMs?: number
): InventoryOnceReservationInterval | undefined {
  /** Only active broad claims need their immutable declared dimensions; exact and terminal rows need no catalogue read. */
  const reservation = operation.reservationAfter;
  const qualifiedDimensionIds =
    reservation.status === InventoryReservationStatus.Active && reservation.allocations.length === 0
      ? qualifiedDimensionIdsForRevision(reservation.itemRevisionId)
      : [];
  /** Empty core postings mean this lifecycle version is terminal. */
  const indexKeys = [...new Set(inventoryReservationIndexKeys(reservation, qualifiedDimensionIds))];
  if (indexKeys.length === 0) return undefined;
  /** Closing by a later version preserves expiry even when the next operation occurs after it. */
  const end = Math.min(
    operation.reservationAfter.expiresAtEpochMs ?? Infinity,
    nextChangedAtEpochMs ?? Infinity
  );
  return {
    operationId: operation.operationId,
    reservationId: operation.reservationId,
    lifecycleSequence: operation.lifecycleSequence,
    from: operation.reservationAfter.lastChangedAtEpochMs,
    until: end === Infinity ? null : end,
    indexKeys,
  };
}

/** Namespace and fact kind are added by the shared state owner before hashing this exact key. */
export function inventoryOnceReservationNodeKey(indexKey: string, operationId: string): string {
  return JSON.stringify([indexKey, operationId]);
}

/** Refresh only physical tree summaries; claim admission and matching remain in core. */
export function refreshInventoryOnceReservationNode(
  node: InventoryOnceReservationTreeNode,
  left: InventoryOnceReservationTreeNode | undefined,
  right: InventoryOnceReservationTreeNode | undefined
): InventoryOnceReservationTreeNode {
  /** Null is the persisted representation of an unbounded interval end. */
  const latest = Math.max(
    node.until ?? Infinity,
    left ? left.latestUntil ?? Infinity : -Infinity,
    right ? right.latestUntil ?? Infinity : -Infinity
  );
  return {
    ...node,
    leftOperationId: left?.operationId ?? null,
    rightOperationId: right?.operationId ?? null,
    height: 1 + Math.max(left?.height ?? 0, right?.height ?? 0),
    size: 1 + (left?.size ?? 0) + (right?.size ?? 0),
    latestUntil: latest === Infinity ? null : latest,
  };
}

/** Create one leaf before physical balancing attaches existing child rows. */
export function inventoryOnceReservationLeaf(
  indexKey: string,
  interval: InventoryOnceReservationInterval,
  exactEvidence?: InventoryReservationExactAllocationEvidence
): InventoryOnceReservationTreeNode {
  return {
    indexKey,
    operationId: interval.operationId,
    reservationId: interval.reservationId,
    lifecycleSequence: interval.lifecycleSequence,
    ...(exactEvidence === undefined ? {} : { exactEvidence }),
    from: interval.from,
    until: interval.until,
    leftOperationId: null,
    rightOperationId: null,
    height: 1,
    size: 1,
    latestUntil: interval.until,
  };
}

/** Build balanced native trees for deliberate full-world publication, never for an ordinary query. */
export function inventoryOnceReservationTrees(
  operations: readonly InventoryReservationOperation[],
  qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision
): InventoryOnceReservationTrees {
  /** Latest accepted lifecycle per claim determines the preceding interval's exclusive end. */
  const current = new Map<string, InventoryReservationOperation>();
  /** Each active version is retained once before being expanded into core-defined posting trees. */
  const intervals = new Map<string, InventoryOnceReservationInterval>();
  /** Build each retained operation's compact exact payloads once, without rereading its other allocations per node. */
  const exactEvidenceByOperation = new Map<
    string,
    ReadonlyMap<string, InventoryReservationExactAllocationEvidence>
  >();
  for (const operation of [...operations].sort(
    /** Keep results in stable persisted identity order. */
    (left, right) => left.lifecycleSequence - right.lifecycleSequence
  )) {
    const previous = current.get(operation.reservationId);
    if (previous) {
      const closed = inventoryOnceReservationInterval(
        previous,
        qualifiedDimensionIdsForRevision,
        operation.reservationAfter.lastChangedAtEpochMs
      );
      if (closed) intervals.set(previous.operationId, closed);
    }
    current.set(operation.reservationId, operation);
    const interval = inventoryOnceReservationInterval(operation, qualifiedDimensionIdsForRevision);
    if (interval) {
      intervals.set(operation.operationId, interval);
      exactEvidenceByOperation.set(
        operation.operationId,
        new Map(
          inventoryReservationExactEvidencePostings(operation).map(/** Map each selected posting to its exact retained identity. */ (posting) => [
            posting.key,
            posting.evidence,
          ])
        )
      );
    }
  }
  /** Each key owns a native tree containing only versions that actually had that core posting. */
  const postings = new Map<string, InventoryOnceReservationInterval[]>();
  for (const interval of intervals.values()) {
    for (const key of interval.indexKeys) {
      const values = postings.get(key) ?? [];
      values.push(interval);
      postings.set(key, values);
    }
  }
  /** Full indexing writes each root and node once, with deterministic balanced shape. */
  const roots: InventoryOnceReservationTreeRoot[] = [];
  const nodes: InventoryOnceReservationTreeNode[] = [];
  for (const [indexKey, values] of postings) {
    values.sort(compareInventoryOnceReservationIntervals);
    const build = /** Resolve build from the selected document evidence. */ (start: number, end: number): InventoryOnceReservationTreeNode | undefined => {
      if (start >= end) return undefined;
      const middle = Math.floor((start + end) / 2);
      const left = build(start, middle);
      const right = build(middle + 1, end);
      const interval = values[middle]!;
      const node = refreshInventoryOnceReservationNode(
        inventoryOnceReservationLeaf(
          indexKey,
          interval,
          exactEvidenceByOperation.get(interval.operationId)?.get(indexKey)
        ),
        left,
        right
      );
      nodes.push(node);
      return node;
    };
    const root = build(0, values.length)!;
    roots.push(inventoryOnceReservationTreeRoot(root));
  }
  return {
    roots,
    nodes,
    currentOperations: [...current.values()],
    intervals: [...intervals.values()],
  };
}
