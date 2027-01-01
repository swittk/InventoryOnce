import type { InventoryPlacementNodeListOptions } from "../storage.js";
import { InventoryOnceStateRecordKind as Kind } from './record-contract.js';
import { createInventorySparseRecord } from '../sparse-record.js';
import type { InventoryStockPosition, InventoryStockSelector } from '../index.js';
import {
  compareQuantity,
  InventoryOptionalIdentityConstraintKind,
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  inventoryStockPositionMatchesNormalizedSelector,
  inventoryTraceabilityNodeIdentity,
  normalizeInventoryStockSelector,
  zeroQuantity,
  type InventoryProjectionState,
  type InventoryPlacementRelation,
  type InventoryPlacementState,
  type InventoryTraceabilityNodeRef,
  type InventoryTraceabilityRelation,
  type InventoryProjectedLotDefinition,
  type InventoryProjectedPlacementNodeDefinition,
} from '../kernel.js';
import {
  createInMemoryInventorySegmentedPositionStore,
  InventoryReservationQuerySelection,
  InventoryWorldRevisionConflictError,
  type InventorySegmentedPlacementReader,
  type InventorySegmentedPositionReader,
  type InventoryScopedStockPool,
  type InventoryScopedReservationEvidence,
  type ReadInventorySegmentedStockPoolInput,
  type ReadInventorySegmentedDirectContentsInput,
  type InventorySegmentedDirectContents,
} from '../storage-api.js';
import {
  INVENTORY_STATE_PAGE_SIZE,
  InventoryOnceIndexedState,
  inventoryOnceStateRoot,
  type InventoryOnceIndexedPosition,
  type InventoryOnceStateRoots,
  type InventoryOnceStateFact,
} from './indexed-state.js';
import type { InventoryOnceStateRecordQuery } from './document-port.js';
import { InventoryOnceIndexedReservations } from './indexed-reservations.js';
import { inventoryStockPoolRowReader, inventoryStockRowsByRevision, type InventoryStockReportRow } from '../stock-scope.js';

/** One revision-bound indexed reader; public planners recheck its revision after reading. */
export class InventoryOnceIndexedReaders {
  /** Parent reads are reused only within this optimistic read attempt. */
  private readonly parents = new Map<string, Promise<InventoryPlacementRelation | undefined>>();
  /** Metadata is scoped to the requested pool and ancestor closure. */
  private readonly nodes = new Map<
    string,
    Promise<InventoryProjectionState['placementNodes'][string] | undefined>
  >();

  /** Once either view sees a replacement head, neither view may serve the captured publication. */
  private replacedAtRevision?: number;

  /** Bind read caches to one captured publication revision and its verified roots. */
  constructor(
    private readonly state: InventoryOnceIndexedState,
    private readonly capturedRevision: number,
    private readonly roots: InventoryOnceStateRoots,
    private readonly currentRevision: () => Promise<number>
  ) {}

  /** Resolve one direct edge by its deterministic key. */
  relation(nodeId: string): Promise<InventoryPlacementRelation | undefined> {
    let value = this.parents.get(nodeId);
    if (!value) {
      value = this.state.value<InventoryPlacementRelation>(Kind.Placement, nodeId);
      this.parents.set(nodeId, value);
    }
    return value;
  }

  /** Resolve one placement definition without loading unrelated metadata. */
  node(nodeId: string): Promise<InventoryProjectionState['placementNodes'][string] | undefined> {
    let value = this.nodes.get(nodeId);
    if (!value) {
      value = this.state.value<InventoryProjectionState['placementNodes'][string]>(
        Kind.PlacementDefinition,
        nodeId
      );
      this.nodes.set(nodeId, value);
    }
    return value;
  }

  /** Enumerate placement masters without loading stock, catalogue records, or journal history. */
  async placementNodes({ activeHoldersOnly, embodiedBy }: InventoryPlacementNodeListOptions = {}): Promise<readonly InventoryProjectedPlacementNodeDefinition[]> {
    const rows = await this.state.facts({
      recordKind: Kind.PlacementDefinition,
      ...(activeHoldersOnly && { activeHolder: true }),
      ...(embodiedBy && { itemId: embodiedBy.itemId }),
      ...(embodiedBy?.serialId !== undefined && { serialIds: [embodiedBy.serialId] }),
    });
    const nodes: InventoryProjectedPlacementNodeDefinition[] = [];
    for (const row of rows) nodes.push(JSON.parse(row.payloadJson) as InventoryProjectedPlacementNodeDefinition);
    return nodes.sort(
      /** Keep placement masters in deterministic node order. */
      (left, right) => left.definition.nodeId < right.definition.nodeId ? -1
        : left.definition.nodeId > right.definition.nodeId ? 1 : 0,
    );
  }

  /** Enumerate the requested item lot masters, or all masters only when the caller omits the item. */
  async lots(itemId?: string, lotIds?: readonly string[]): Promise<readonly InventoryProjectedLotDefinition[]> {
    const rows = itemId !== undefined && lotIds
      ? await this.state.factsByKeys(Kind.Lot, [...new Set(lotIds)].map(
          /** Qualify each requested lot with its owning item. */
          id => inventoryLotIdentity(itemId, id)
        ))
      : await this.state.facts({
      recordKind: Kind.Lot,
      ...(itemId === undefined ? {} : { itemId }),
    });
    const lots: InventoryProjectedLotDefinition[] = [];
    for (const row of rows) if (row) lots.push(JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition);
    return lots.sort(
      /** Keep lots in stable item and lot identity order. */
      (left, right) => {
        if (left.definition.itemId !== right.definition.itemId)
          return left.definition.itemId < right.definition.itemId ? -1 : 1;
        if (left.definition.lotId !== right.definition.lotId)
          return left.definition.lotId < right.definition.lotId ? -1 : 1;
        return 0;
      },
    );
  }

  /** Read one effective relation for core admission without reconstructing its event history. */
  traceabilityRelation(identity: string): Promise<InventoryTraceabilityRelation | undefined> {
    return this.state.value<InventoryTraceabilityRelation>(Kind.TraceabilityRelation, identity);
  }

  /** Read this exact node's outgoing genealogy; the core helper owns traversal and cycle checks. */
  async outgoingGenealogy(
    node: InventoryTraceabilityNodeRef
  ): Promise<readonly InventoryTraceabilityRelation[]> {
    const rows = await this.state.facts({
      recordKind: Kind.TraceabilityRelation,
      genealogyFromNodeIdentity: inventoryTraceabilityNodeIdentity(node),
    });
    return rows.map(/** Decode the exact selected payload before projecting it. */ (row) => JSON.parse(row.payloadJson) as InventoryTraceabilityRelation);
  }

  /** Follow exact parent keys; the durable reducer owns the acyclic forest invariant. */
  async ancestry(nodeId: string): Promise<readonly string[]> {
    const result: string[] = [];
    const seen = new Set<string>();
    let current: string | undefined = nodeId;
    while (current !== undefined) {
      if (seen.has(current)) throw new Error('InventoryOnce indexed placement contains a cycle.');
      seen.add(current);
      result.push(current);
      current = (await this.relation(current))?.parentNodeId;
    }
    return result;
  }

  /** Query direct children through the parent index, never a descendant-path copy. */
  async children(nodeId: string): Promise<readonly string[]> {
    return (await this.state.facts({ recordKind: Kind.Placement, parentNodeId: nodeId })).map(
      /** Map each selected row to its exact retained identity. */
      (row) => row.recordKey
    );
  }

  /** Enumerate exactly the requested subtree through direct-child pages. */
  async subtree(nodeId: string): Promise<readonly string[]> {
    const result: string[] = [];
    const pending = [nodeId];
    const seen = new Set<string>();
    for (let offset = 0; offset < pending.length; offset++) {
      const id = pending[offset]!;
      if (seen.has(id))
        throw new Error('InventoryOnce indexed placement contains a repeated child.');
      seen.add(id);
      result.push(id);
      for (const child of await this.children(id)) pending.push(child);
    }
    return result;
  }

  /** Capture each related direct edge once under the enclosing optimistic read. */
  private async capturePlacementParents(
    anchors: Iterable<string>
  ): Promise<ReadonlyMap<string, InventoryPlacementRelation | undefined>> {
    /** Retain known roots as well as directed links so shared paths stop at their existing evidence. */
    const relations = new Map<string, InventoryPlacementRelation | undefined>();
    // Fetch siblings in batches, then follow each captured link only once.
    let frontier = new Set(anchors);
    while (frontier.size) {
      const missing: string[] = [];
      for (const id of frontier) if (!this.parents.has(id)) missing.push(id);
      if (missing.length > 1) {
        const facts = await this.state.factsByKeys(Kind.Placement, missing);
        for (let index = 0; index < missing.length; index++) {
          const row = facts[index];
          this.parents.set(missing[index]!, Promise.resolve(row ? JSON.parse(row.payloadJson) as InventoryPlacementRelation : undefined));
        }
      }
      const next = new Set<string>();
      for (const id of frontier) {
        const relation = await this.relation(id);
        relations.set(id, relation);
        const parent = relation?.parentNodeId;
        if (parent !== undefined && !frontier.has(parent) && !relations.has(parent)) next.add(parent);
      }
      frontier = next;
    }
    // A concurrent move may expose a cycle. Validate the captured graph without
    // another document lookup or repeating shared ancestor paths.
    const checked = new Set<string>();
    for (const anchor of relations.keys()) {
      if (checked.has(anchor)) continue;
      const path = new Set<string>();
      let current: string | undefined = anchor;
      while (current !== undefined && !checked.has(current)) {
        if (path.has(current)) throw new Error('InventoryOnce indexed placement contains a cycle.');
        path.add(current);
        current = relations.get(current)?.parentNodeId;
      }
      for (const id of path) checked.add(id);
    }
    return relations;
  }

  /** Materialize only a topology, explicitly requested for export or a native scoped reducer. */
  async placement(nodeIds?: readonly string[]): Promise<InventoryPlacementState> {
    const relations: InventoryPlacementRelation[] = [];
    if (nodeIds === undefined) {
      for (const row of await this.state.facts({ recordKind: Kind.Placement }))
        relations.push(JSON.parse(row.payloadJson) as InventoryPlacementRelation);
    } else {
      for (const relation of (await this.capturePlacementParents(nodeIds)).values())
        if (relation) relations.push(relation);
    }
    const relationByNodeId = createInventorySparseRecord<InventoryPlacementRelation>();
    const childNodeIdsByParentNodeId = createInventorySparseRecord<string[]>();
    for (const relation of relations) {
      relationByNodeId[relation.nodeId] = relation;
      (childNodeIdsByParentNodeId[relation.parentNodeId] ??= []).push(relation.nodeId);
    }
    for (const children of Object.values(childNodeIdsByParentNodeId)) children.sort();
    return { relationByNodeId, childNodeIdsByParentNodeId };
  }

  /** Capture one initial revision, then expose fresh publication checks to the core reader. */
  private revisionReader(): () => Promise<number> {
    let first = true;
    return /** The first read establishes the capture; later reads inspect the live publication. */ async () => {
      if (first) {
        first = false;
        return this.capturedRevision;
      }
      const revision = await this.currentRevision();
      if (revision !== this.capturedRevision) this.replacedAtRevision = revision;
      return revision;
    };
  }

  /** Refuse an observed replacement without adding any storage reads. */
  private assertCapturedRevision(): void {
    const revision = this.replacedAtRevision;
    if (revision !== undefined)
      throw new InventoryWorldRevisionConflictError(this.capturedRevision, revision);
  }

  /** Fence both siblings, including operations already in flight when one observes replacement. */
  private async readCaptured<T>(read: () => Promise<T>): Promise<T> {
    this.assertCapturedRevision();
    try {
      return await read();
    } finally {
      this.assertCapturedRevision();
    }
  }

  /** Share the same capture and verified root boundary across both public views. */
  private capturedSegment(kind: 'placement' | 'position') {
    return {
      /** Expose capture followed by fresh revision checks. */
      revision: this.revisionReader(),
      /** Read the root only while this captured publication is still eligible. */
      contentRoot: () => {
        this.assertCapturedRevision();
        return inventoryOnceStateRoot(this.roots, kind);
      },
    };
  }

  /** Database-backed placement capability with constant-size authenticated root reads. */
  placementReader(): InventorySegmentedPlacementReader {
    return {
      ...this.capturedSegment('placement'),
      /** Read one exact parent from the captured placement. */
      parentNodeId: (id) => this.readCaptured(
        /** Resolve just the parent's key from the indexed edge. */
        async () => (await this.relation(id))?.parentNodeId
      ),
      /** Fetch direct edges in key batches without walking ancestors or enumerating the tree. */
      parentNodeIds: (ids) => this.readCaptured(
        /** Unplaced nodes and roots have no live relation. */
        async () => {
          const parents = new Map<string, string>();
          for (const row of await this.state.factsByKeys(Kind.Placement, ids)) {
            if (!row) continue;
            const relation: InventoryPlacementRelation = JSON.parse(row.payloadJson);
            parents.set(row.recordKey, relation.parentNodeId);
          }
          return parents;
        }
      ),
      /** Read the captured direct children for this node. */
      childNodeIds: (id) => this.readCaptured(
        /** Read one parent-index range. */
        () => this.children(id)
      ),
      /** Read the captured chain for this node. */
      ancestry: (id) => this.readCaptured(
        /** Follow the cached direct parents under the capture. */
        () => this.ancestry(id)
      ),
      /** Read the captured descendants for this node. */
      subtreeNodeIds: (id) => this.readCaptured(
        /** Enumerate just this captured subtree. */
        () => this.subtree(id)
      ),
      /** Materialize the captured topology. */
      materialize: () => this.readCaptured(
        /** Read every edge only for this explicit topology export. */
        () => this.placement()
      ),
    };
  }

  /** Decode independently indexed position records. */
  private positions(rows: readonly InventoryOnceStateFact[]): readonly InventoryStockPosition[] {
    return rows.map(
      /** Decode the exact selected payload before projecting it. */
      (row) => (JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition).position
    );
  }

  /** Select positive serial owners once per item. Serial names can repeat across different items. */
  async positiveSerials(
    keys: readonly Pick<InventoryStockPosition['key'], 'itemId' | 'serialId'>[]
  ): Promise<Map<string, InventoryStockPosition>> {
    const groups = new Map<string, Set<string>>();
    for (const { itemId, serialId } of keys) {
      if (serialId === undefined) continue;
      let ids = groups.get(itemId);
      if (!ids) groups.set(itemId, ids = new Set());
      ids.add(serialId);
    }
    const owners = new Map<string, InventoryStockPosition>();
    for (const [itemId, ids] of groups) {
      const rows = await this.state.facts({ recordKind: Kind.Position, itemId, serialIds: [...ids] });
      for (const position of this.positions(rows)) {
        const quantity = position.measurements.primary.quantity;
        if (compareQuantity(quantity, zeroQuantity(quantity.unit)) > 0)
          owners.set(inventorySerialIdentity(itemId, position.key.serialId!), position);
      }
    }
    return owners;
  }

  /** For item/subtree queries, fetch stock pages one at a time so a smaller subtree can stop this read. */
  private async *readPositionCandidatePages(
    query: Omit<InventoryOnceStateRecordQuery, 'namespaceId' | 'limit' | 'afterKey'>
  ): AsyncGenerator<readonly InventoryOnceStateFact[], void, void> {
    let afterKey: string | undefined;
    while (true) {
      const page = await this.state.page({
        ...query,
        ...(afterKey === undefined ? {} : { afterKey }),
        limit: 128,
      });
      if (!page.length) break;
      yield page;
      if (this.state.pageEnded(page.length, 128)) break;
      afterKey = page[page.length - 1]!.recordKey;
    }
  }

  /** For item/subtree queries, fetch child pages only while the item side still has unread stock. */
  private async *readSubtreeCandidatePages(
    roots: readonly string[]
  ): AsyncGenerator<readonly string[], void, void> {
    /** Overlapping roots reuse fully read descendants, not merely queued nodes. */
    const completed = new Set<string>();
    for (const root of roots) {
      if (completed.has(root)) continue;
      /** A root is included even when it has no parent row or children. */
      const pending = [root];
      /** Check repeated edges within this traversal even when their targets are already complete. */
      const seen = new Set<string>([root]);
      yield [root];
      for (let offset = 0; offset < pending.length; offset++) {
        /** Each parent starts at its first child page. */
        let afterKey: string | undefined;
        while (true) {
          const page = await this.state.page({
            recordKind: Kind.Placement,
            parentNodeId: pending[offset]!,
            ...(afterKey === undefined ? {} : { afterKey }),
            limit: 128,
          });
          if (!page.length) break;
          const children: string[] = [];
          for (const { recordKey: child } of page) {
            if (seen.has(child))
              throw new Error('InventoryOnce indexed placement contains a repeated child.');
            seen.add(child);
            if (completed.has(child)) continue;
            pending.push(child);
            children.push(child);
          }
          if (children.length > 0) yield children;
          if (this.state.pageEnded(page.length, 128)) break;
          afterKey = page[page.length - 1]!.recordKey;
        }
      }
      // All newly reached nodes are complete only after every child page has been checked.
      for (const nodeId of pending) completed.add(nodeId);
    }
  }

  /** Resolve the selected subtree union once per distinct placement, sharing answers on joined paths. */
  private async placementsWithin(
    candidates: Iterable<InventoryOnceIndexedPosition>,
    roots: readonly string[],
  ): Promise<ReadonlyMap<string, boolean>> {
    const matches = new Map<string, boolean>();
    for (const root of roots) matches.set(root, true);
    // Every parent on a completed path has the same membership as its first known ancestor.
    const path = new Set<string>();
    for (const { position } of candidates) {
      let id = position.key.placementNodeId;
      if (id === undefined || matches.has(id)) continue;
      while (id !== undefined && !matches.has(id)) {
        if (path.has(id)) throw new Error('InventoryOnce indexed placement contains a cycle.');
        path.add(id);
        id = (await this.relation(id))?.parentNodeId;
      }
      const selected = id !== undefined && matches.get(id) === true;
      for (const visited of path) matches.set(visited, selected);
      path.clear();
    }
    return matches;
  }

  /** Query selected item/revision/serial/placement indexes, then use the native selector predicate. */
  private async queryIndexedPositions(
    raw: InventoryStockSelector
  ): Promise<readonly InventoryOnceIndexedPosition[]> {
    const selector = normalizeInventoryStockSelector(raw);
    // Qualify lots before reading any candidate page. A lot number alone can name many items.
    const lotIdentities = selector.lot?.kind === InventoryOptionalIdentityConstraintKind.Allowed
      ? selector.lot.valueIds?.map(/** Use the same identity as the position writer. */ id => inventoryLotIdentity(selector.itemId, id))
      : undefined;
    const unresolved = selector.whereaboutsStates || selector.whereabouts?.kind === InventoryOptionalIdentityConstraintKind.Allowed;
    // Last-known placement is never a current placement or a member of a current subtree.
    if (unresolved && (selector.withinPlacementNodeIds || selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed)) return [];
    const query = {
      recordKind: unresolved ? Kind.WhereaboutsPosition : Kind.Position,
      itemId: selector.itemId,
      ...(lotIdentities ? { lotIdentities } : {}),
      // Serial selectors include negative balances as well as unique positive owners.
      ...(selector.serial?.kind === InventoryOptionalIdentityConstraintKind.Allowed && selector.serial.valueIds
        ? { serialIds: selector.serial.valueIds } : {}),
      ...(selector.itemRevisionIds ? { itemRevisionIds: selector.itemRevisionIds } : {}),
    };
    let direct =
      selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed
        ? selector.placement.valueIds
        : selector.placementNodeIds;
    const found = new Map<string, InventoryOnceIndexedPosition>();
    /** A completed item stream already contains the rows; do not fetch them again below. */
    let selectedFromItemPages = false;
    let selectedFromSubtreePages = false;
    if (selector.withinPlacementNodeIds && direct === undefined) {
      const itemPages = this.readPositionCandidatePages(query);
      const subtreePages = this.readSubtreeCandidatePages(selector.withinPlacementNodeIds);
      /** Retain bounded item pages until either the item stream or the subtree finishes. */
      const itemRows: InventoryOnceStateFact[] = [];
      /** Union all requested roots without querying one selected placement twice. */
      const descendants = new Set<string>();
      while (true) {
        // Start with stock so a tiny item can finish without visiting empty shelves.
        const itemPage = await itemPages.next();
        if (itemPage.done) {
          for (const position of this.indexedPositions(itemRows)) {
            found.set(inventoryStockPositionIdentity(position.position.key), position);
          }
          selectedFromItemPages = true;
          break;
        }
        itemRows.push(...itemPage.value);
        const subtreePage = await subtreePages.next();
        if (subtreePage.done) {
          direct = [...descendants];
          selectedFromSubtreePages = true;
          break;
        }
        for (const nodeId of subtreePage.value) descendants.add(nodeId);
      }
      // These cursors own no background reads; closing them stops the unfinished side here.
      await itemPages.return(undefined);
      await subtreePages.return(undefined);
    }
    // Direct+within selectors keep their direct query. The candidate ancestry and native predicate
    // below enforce the intersection without walking unrelated descendants.
    if (!selectedFromItemPages) {
      // Without a placement constraint, read the item posting once.
      for (let offset = 0; offset < (direct?.length ?? 1); offset += 128) {
        const rows = await this.state.facts({
          ...query,
          ...(direct === undefined ? {} : { placementNodeIds: direct.slice(offset, offset + 128) }),
        });
        for (const position of this.indexedPositions(rows))
          found.set(inventoryStockPositionIdentity(position.position.key), position);
      }
    }
    // Descendant-index candidates already match the subtree. For direct and item-index
    // candidates, test the same inclusive ancestry without repeating the walk per lot.
    const { withinPlacementNodeIds, ...residual } = selector;
    const membership = withinPlacementNodeIds !== undefined && !selectedFromSubtreePages
      ? await this.placementsWithin(found.values(), withinPlacementNodeIds)
      : undefined;
    // Deficits consume capacity in position-identity order. Match the core's character order;
    // locale sorting can charge the same shortage against a different lot.
    const orderedPositions = [...found.entries()].sort(/** Keep results in stable persisted identity order. */ ([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    );
    const selected: InventoryOnceIndexedPosition[] = [];
    for (const [, position] of orderedPositions) {
      const key = position.position.key;
      if (membership && (key.placementNodeId === undefined || !membership.get(key.placementNodeId))) continue;
      if (inventoryStockPositionMatchesNormalizedSelector(key, residual)) selected.push(position);
    }
    return selected;
  }

  /** Preserve provenance for pool reads while returning only positions to the public position reader. */
  async queryPositions(
    selector: InventoryStockSelector
  ): Promise<readonly InventoryStockPosition[]> {
    return (await this.queryIndexedPositions(selector)).map(/** Project the selected value for this bounded operation. */ (value) => value.position);
  }

  /** Decode complete indexed values once; allocation also needs their retained FIFO age. */
  private indexedPositions(
    rows: readonly InventoryOnceStateFact[]
  ): readonly InventoryOnceIndexedPosition[] {
    return rows.map(/** Decode the exact selected payload before projecting it. */ (row) => JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition);
  }

  /** Database-backed position capability; whole materialization remains an explicit export. */
  positionReader(): InventorySegmentedPositionReader {
    return {
      ...this.capturedSegment('position'),
      /** Read one position at its exact key. */
      position: (id) => this.readCaptured(
        /** Fetch one row and unwrap its retained position. */
        async () => (await this.state.value<InventoryOnceIndexedPosition>(Kind.Position, id))?.position
      ),
      /** Read one positive position at its item-qualified serial index. */
      positivePositionBySerial: (itemId, serialId) =>
        this.readCaptured(
          /** Apply the positive-stock check to the exact serial index. */
          async () => (await this.positiveSerials([{ itemId, serialId }])).get(inventorySerialIdentity(itemId, serialId))
        ),
      /** Read positions on the requested item. */
      positionsByItem: (itemId) => this.readCaptured(
        /** Decode the item's indexed position page range. */
        async () => this.positions(await this.state.facts({ recordKind: Kind.Position, itemId }))
      ),
      /** Read positions on the requested revision. */
      positionsByItemRevision: (itemRevisionId) => this.readCaptured(
        /** Decode only positions matching this immutable item revision. */
        async () => this.positions(
          await this.state.facts({ recordKind: Kind.Position, itemRevisionIds: [itemRevisionId] })
        )
      ),
      /** Read positions directly in the requested placement. */
      positionsByPlacement: (placementNodeId) => this.readCaptured(
        /** Decode only rows at this exact placement key. */
        async () => this.positions(
          await this.state.facts({ recordKind: Kind.Position, placementNodeIds: [placementNodeId] })
        )
      ),
      /** Only unresolved positions carry this last-placement membership. */
      whereaboutsPositions: (placementNodeIds) => this.readCaptured(
        /** Restrict membership to unresolved cohorts in the captured publication. */
        async () => {
          const rows = await this.state.facts({
            recordKind: Kind.WhereaboutsPosition,
            ...(placementNodeIds ? { placementNodeIds } : {}),
          });
          return this.positions(rows);
        }
      ),
      /** Read positions using the native selector and this publication's ancestry. */
      queryPositions: (selector) => this.readCaptured(
        /** Evaluate the normal selector against the captured rows and ancestry. */
        () => this.queryPositions(selector)
      ),
      /** Materialize only positions in this captured publication. */
      materialize: () => this.readCaptured(
        /** Read all position rows only for this explicit export. */
        async () => createInMemoryInventorySegmentedPositionStore({
          positions: this.positions(await this.state.facts({ recordKind: Kind.Position })),
          revision: this.capturedRevision,
        }).materialize()
      ),
    };
  }

  /** Use the same temporal postings for present and past holds, plus two revision-wide broad diagnostics. */
  private async claims(
    input: ReadInventorySegmentedStockPoolInput,
    positions: InventoryScopedStockPool['positions']
  ): Promise<readonly InventoryScopedReservationEvidence[]> {
    // Dependency planners that need only physical rows must not touch claim postings or retained history.
    if (input.physicalOnly) return [];
    if (input.itemRevisionId === undefined) {
      const reservations: InventoryScopedReservationEvidence[] = [];
      for (const [itemRevisionId, rows] of inventoryStockRowsByRevision(positions))
        reservations.push(...await this.claims({ ...input, itemRevisionId }, rows));
      return reservations;
    }
    const index = new InventoryOnceIndexedReservations(this.state);
    const exact = await index.queryExactEvidence({
      itemRevisionId: input.itemRevisionId,
      atEpochMs: input.reservationAtEpochMs,
      positions: positions.map(/** Map each selected row to its exact retained identity. */ (row) => row.position.key),
    });
    const broad = input.exactHoldsOnly
      ? []
      : (
          await index.query(
            {
              selection: InventoryReservationQuerySelection.BroadRepresentatives,
              itemRevisionId: input.itemRevisionId,
              atEpochMs: input.reservationAtEpochMs,
            },
            /** Resolve the selected typed input for this indexed operation. */
            () => {
              // Revision-wide broad diagnostics never need item definitions.
              throw new Error(
                'InventoryOnce broad reservation diagnostic unexpectedly requested item dimensions.'
              );
            }
          )
        ).operations;
    /** Core grouping already omitted empty exact trims; broad representatives are a separate revision-wide diagnostic. */
    const result: InventoryScopedReservationEvidence[] = [
      ...exact,
      ...broad.map(/** Project the selected operation for this bounded operation. */ (operation) => operation.reservationAfter),
    ];
    result.sort(/** Keep results in stable persisted identity order. */ (left, right) =>
      left.reservationId < right.reservationId
        ? -1
        : left.reservationId > right.reservationId
        ? 1
        : 0
    );
    return result;
  }

  /** Read these positions' exact lot expiry under the same optimistic projection capture. */
  lotExpiryEvidence(
    positions: readonly InventoryStockPosition[]
  ): Promise<readonly (number | undefined)[]> {
    return this.readCaptured(/** Resolve the selected lot IDs before reading registry evidence. */ async () => {
      /** Hold each item-qualified lot once even when multiple positions use it. */
      const ids = new Set<string>();
      for (const { key } of positions)
        if (key.lotId) ids.add(inventoryLotIdentity(key.itemId, key.lotId));
      const keys = [...ids];
      const facts = await this.state.factsByKeys(Kind.Lot, keys);
      /** Reattach the exact expiry values in the original position order. */
      const expiry = new Map<string, number>();
      for (let i = 0; i < keys.length; i++) {
        const row = facts[i];
        if (!row) continue;
        const lot = JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition;
        if (lot.definition.expiresAtEpochMs !== undefined)
          expiry.set(keys[i]!, lot.definition.expiresAtEpochMs);
      }
      return positions.map(/** Map each selected entries to its exact retained identity. */ ({ key }) =>
        key.lotId ? expiry.get(inventoryLotIdentity(key.itemId, key.lotId)) : undefined
      );
    });
  }

  /** Build only requested signed rows, real ancestry, lot/use-by metadata and claim evidence. */
  async stockPool(input: ReadInventorySegmentedStockPoolInput): Promise<InventoryScopedStockPool> {
    const positions = await this.stockRows(await this.queryIndexedPositions(input.selector), true);
    return { positions, reservations: await this.claims(input, positions) };
  }

  /** Read item postings in bounded unions. A small selection must never become a whole-stock scan. */
  async stockOverviewRows(itemIds: ReadonlySet<string>, datedOnly = false): Promise<readonly InventoryStockReportRow[]> {
    if (!itemIds.size || !this.roots.position.count) return [];
    const ids = [...itemIds];
    if (datedOnly) return this.datedStockRows(ids);
    const rows: InventoryOnceIndexedPosition[] = [];
    for (let offset = 0; offset < ids.length; offset += INVENTORY_STATE_PAGE_SIZE) {
      const batch = ids.slice(offset, offset + INVENTORY_STATE_PAGE_SIZE);
      const facts = await this.state.facts({
        recordKind: Kind.Position,
        ...(batch.length === 1 ? { itemId: batch[0]! } : { itemIds: batch }),
      });
      for (const row of facts) rows.push(JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition);
    }
    return this.stockRows(rows, false);
  }

  /** Join dated lot and placement definitions to current balances without loading undated stock. */
  private async datedStockRows(ids: readonly string[]): Promise<readonly InventoryStockReportRow[]> {
    const placementNodes = createInventorySparseRecord<InventoryProjectedPlacementNodeDefinition>();
    const nodes = new Set<string>();
    for (const row of await this.state.facts({ recordKind: Kind.PlacementDefinition, hasUseBy: true })) {
      placementNodes[row.recordKey] = JSON.parse(row.payloadJson) as InventoryProjectedPlacementNodeDefinition;
      nodes.add(row.recordKey);
    }
    // A move changes one direct edge. No descendant balances or inherited dates need rewriting.
    const placements = [...nodes];
    for (let offset = 0; offset < placements.length && this.roots.placement.count > 0;) {
      const parentNodeIds = placements.slice(offset, offset + INVENTORY_STATE_PAGE_SIZE);
      offset += parentNodeIds.length;
      for (const child of await this.state.facts({ recordKind: Kind.Placement, parentNodeIds })) {
        if (nodes.has(child.recordKey)) continue;
        nodes.add(child.recordKey);
        placements.push(child.recordKey);
      }
    }

    const lots = createInventorySparseRecord<InventoryProjectedLotDefinition>();
    // A balance can qualify through both its lot and its placement. Decode it once.
    const selected = new Map<string, InventoryOnceIndexedPosition>();
    const anchors = new Set<string>();
    const collect = /** Keep exact position identity across both indexes. */ (facts: readonly InventoryOnceStateFact[]) => {
      for (const row of facts) {
        if (selected.has(row.recordKey)) continue;
        selected.set(row.recordKey, JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition);
        // Every returned row carries its full ancestry, even when only its lot is dated.
        if (row.placementNodeId) anchors.add(row.placementNodeId);
      }
    };
    for (let offset = 0; offset < ids.length; offset += INVENTORY_STATE_PAGE_SIZE) {
      const itemIds = ids.slice(offset, offset + INVENTORY_STATE_PAGE_SIZE);
      const datedLots = await this.state.facts({ recordKind: Kind.Lot, itemIds, hasUseBy: true });
      for (let start = 0; start < datedLots.length; start += INVENTORY_STATE_PAGE_SIZE) {
        const lotIdentities: string[] = [];
        for (const row of datedLots.slice(start, start + INVENTORY_STATE_PAGE_SIZE)) {
          lots[row.recordKey] = JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition;
          lotIdentities.push(row.recordKey);
        }
        collect(await this.state.facts({ recordKind: Kind.Position, lotIdentities }));
      }
      for (let start = 0; start < placements.length; start += INVENTORY_STATE_PAGE_SIZE) {
        collect(await this.state.facts({
          recordKind: Kind.Position, itemIds, placementNodeIds: placements.slice(start, start + INVENTORY_STATE_PAGE_SIZE),
        }));
      }
    }
    // Parent capture validates optimistic reads and includes any earlier cutoff above a nested root.
    const ancestors = await this.capturePlacementParents(anchors);
    const readRow = inventoryStockPoolRowReader({
      lots, placementNodes, placementNodeIdByEmbodiedSerialIdentity: createInventorySparseRecord<string>(),
    }, /** Follow the captured path to the earliest applicable cutoff. */ id => ancestors.get(id)?.parentNodeId);
    const positions: InventoryStockReportRow[] = [];
    for (const { position, layerStartedAtEpochMs } of selected.values()) positions.push(readRow(position, layerStartedAtEpochMs));
    return positions;
  }

  /** Resolve inherited metadata once per selected pool. Only planners need embodiment lookup. */
  private async stockRows(
    rows: readonly InventoryOnceIndexedPosition[], includeEmbodiments: boolean
  ): Promise<InventoryScopedStockPool['positions']> {
    const positions: InventoryScopedStockPool['positions'][number][] = [];
    const lotIds = new Set<string>();
    const anchors = new Set<string>();
    for (const { position } of rows) {
      const key = position.key;
      if (key.placementNodeId) anchors.add(key.placementNodeId);
      if (key.lotId) lotIds.add(inventoryLotIdentity(key.itemId, key.lotId));
    }
    // Only direct links and immutable node facts are captured here. The shared
    // core pool reader expands ancestry on demand and folds inherited expiry once.
    const ancestors = await this.capturePlacementParents(anchors);
    const lots = createInventorySparseRecord<InventoryProjectedLotDefinition>();
    const placementNodes = createInventorySparseRecord<InventoryProjectedPlacementNodeDefinition>();
    const placementNodeIdByEmbodiedSerialIdentity = createInventorySparseRecord<string>();
    const missingNodes: string[] = [];
    for (const id of ancestors.keys()) if (!this.nodes.has(id)) missingNodes.push(id);
    const lotKeys = [...lotIds];
    // The two bounded exact-key reads are independent and preserve missing slots.
    const [lotRows, nodeRows] = await Promise.all([
      this.state.factsByKeys(Kind.Lot, lotKeys),
      this.state.factsByKeys(Kind.PlacementDefinition, missingNodes),
    ]);
    for (let i = 0; i < lotKeys.length; i++) {
      const row = lotRows[i];
      if (row) lots[lotKeys[i]!] = JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition;
    }
    for (let i = 0; i < missingNodes.length; i++) {
      const id = missingNodes[i]!;
      const row = nodeRows[i];
      if (!this.nodes.has(id))
        this.nodes.set(
          id,
          Promise.resolve(
            row
              ? (JSON.parse(row.payloadJson) as InventoryProjectedPlacementNodeDefinition)
              : undefined
          )
        );
    }
    for (const id of ancestors.keys()) {
      const definition = await this.node(id);
      if (definition) placementNodes[id] = definition;
    }
    const readRow = inventoryStockPoolRowReader({
      /** Exact current lot definitions requested by these rows. */
      lots,
      /** Captured ancestry definitions plus the selected live embodiment, if present. */
      placementNodes,
      /** Recognized serials retain the original item-scoped embodiment identity. */
      placementNodeIdByEmbodiedSerialIdentity,
    }, /** Resolve the previously captured direct link without another document read. */ (id) => ancestors.get(id)?.parentNodeId);
    if (includeEmbodiments) {
      const serials = new Set<string>();
      for (const { position: { key } } of rows)
        if (key.serialId) serials.add(inventorySerialIdentity(key.itemId, key.serialId));
      const identities = [...serials];
      const bindings = await this.state.factsByKeys(Kind.PlacementEmbodimentBinding, identities);
      const ids = new Set<string>();
      for (let i = 0; i < bindings.length; i++) {
        const binding = bindings[i];
        if (!binding) continue;
        ids.add(binding.placementNodeId);
        placementNodeIdByEmbodiedSerialIdentity[identities[i]!] = binding.placementNodeId;
      }
      await Promise.all([...ids].map(/** Share definitions with the captured ancestry. */ async id => {
        const definition = await this.node(id);
        if (definition) placementNodes[id] = definition;
      }));
    }
    for (const { position, layerStartedAtEpochMs } of rows)
      positions.push(readRow(position, layerStartedAtEpochMs));
    return positions;
  }

  /** Read direct-contents planning evidence through source, parent and serial indexes. */
  async directContents(
    input: ReadInventorySegmentedDirectContentsInput
  ): Promise<InventorySegmentedDirectContents> {
    const positions = await this.positionReader().positionsByPlacement(input.sourceNodeId);
    const children: InventorySegmentedDirectContents['children'][number][] = [];
    const nodeIds = await this.children(input.sourceNodeId);
    const definitions = await Promise.all(nodeIds.map(/** Load all direct children at this cut. */ id => this.node(id)));
    const keys = [];
    for (const row of definitions) if (row?.definition.embodiedBy) keys.push(row.definition.embodiedBy);
    const owners = await this.positiveSerials(keys);
    for (const [i, nodeId] of nodeIds.entries()) {
      const embodied = definitions[i]?.definition.embodiedBy;
      const position = embodied && owners.get(inventorySerialIdentity(embodied.itemId, embodied.serialId));
      children.push({ nodeId, ...(position ? { embodiedPosition: position } : {}) });
    }
    return {
      positions,
      children,
      destinationAncestry: await this.ancestry(input.destinationNodeId),
    };
  }
}
