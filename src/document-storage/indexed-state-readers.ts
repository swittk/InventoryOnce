import { InventoryOnceStateRecordKind as Kind } from './record-contract.js';
import { createInventorySparseRecord } from '../sparse-record.js';
import type { InventoryStockPosition, InventoryStockSelector } from '../index.js';
import {
  compareQuantity,
  emptyInventoryPlacementState,
  inventoryEffectiveUseByFromAncestry,
  InventoryOptionalIdentityConstraintKind,
  inventoryLotIdentity,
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
  type InventorySegmentedPlacementReader,
  type InventorySegmentedPositionReader,
  type InventoryScopedStockPool,
  type InventoryScopedReservationEvidence,
  type ReadInventorySegmentedStockPoolInput,
  type ReadInventorySegmentedDirectContentsInput,
  type InventorySegmentedDirectContents,
} from '../storage-api.js';
import {
  InventoryOnceIndexedState,
  inventoryOnceStateRoot,
  type InventoryOnceIndexedPosition,
  type InventoryOnceStateRoots,
  type InventoryOnceStateFact,
} from './indexed-state.js';
import type { InventoryOnceStateRecordQuery } from './document-port.js';
import { InventoryOnceIndexedReservations } from './indexed-reservations.js';

/** One revision-bound indexed reader; public planners recheck its revision after reading. */
export class InventoryOnceIndexedReaders {
  /** Parent reads are reused only within this optimistic read attempt. */
  private readonly parents = new Map<string, Promise<InventoryPlacementRelation | undefined>>();
  /** Metadata is scoped to the requested pool and ancestor closure. */
  private readonly nodes = new Map<
    string,
    Promise<InventoryProjectionState['placementNodes'][string] | undefined>
  >();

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
  async placementNodes(): Promise<readonly InventoryProjectedPlacementNodeDefinition[]> {
    const rows = await this.state.facts({ recordKind: Kind.PlacementDefinition });
    const nodes: InventoryProjectedPlacementNodeDefinition[] = [];
    for (const row of rows) nodes.push(JSON.parse(row.payloadJson) as InventoryProjectedPlacementNodeDefinition);
    return nodes.sort(
      /** Keep placement masters in deterministic node order. */
      (left, right) => left.definition.nodeId < right.definition.nodeId ? -1
        : left.definition.nodeId > right.definition.nodeId ? 1 : 0,
    );
  }

  /** Enumerate the requested item lot masters, or all masters only when the caller omits the item. */
  async lots(itemId?: string): Promise<readonly InventoryProjectedLotDefinition[]> {
    const rows = await this.state.facts({
      recordKind: Kind.Lot,
      ...(itemId === undefined ? {} : { itemId }),
    });
    const lots: InventoryProjectedLotDefinition[] = [];
    for (const row of rows) lots.push(JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition);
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

  /** Materialize only a topology, explicitly requested for export or a native scoped reducer. */
  async placement(nodeIds?: readonly string[]): Promise<InventoryPlacementState> {
    const relations: InventoryPlacementRelation[] = [];
    if (nodeIds === undefined) {
      for (const row of await this.state.facts({ recordKind: Kind.Placement }))
        relations.push(JSON.parse(row.payloadJson) as InventoryPlacementRelation);
    } else {
      const seen = new Set<string>();
      for (const nodeId of nodeIds) {
        for (const ancestor of await this.ancestry(nodeId)) {
          if (seen.has(ancestor)) continue;
          seen.add(ancestor);
          const relation = await this.relation(ancestor);
          if (relation) relations.push(relation);
        }
      }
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
    return /** Resolve the selected typed input for this indexed operation. */ async () => {
      if (first) {
        first = false;
        return this.capturedRevision;
      }
      return this.currentRevision();
    };
  }

  /** Database-backed placement capability with constant-size authenticated root reads. */
  placementReader(): InventorySegmentedPlacementReader {
    return {
      revision: this.revisionReader(),
      contentRoot: /** Supply the content root required by this indexed read or write. */ () => inventoryOnceStateRoot(this.roots, 'placement'),
      parentNodeId: /** Supply the parent node id required by this indexed read or write. */ async (id) => (await this.relation(id))?.parentNodeId,
      childNodeIds: /** Supply the child node ids required by this indexed read or write. */ (id) => this.children(id),
      ancestry: /** Supply the ancestry required by this indexed read or write. */ (id) => this.ancestry(id),
      subtreeNodeIds: /** Supply the subtree node ids required by this indexed read or write. */ (id) => this.subtree(id),
      materialize: /** Supply the materialize required by this indexed read or write. */ () => this.placement(),
    };
  }

  /** Decode independently indexed position records. */
  private positions(rows: readonly InventoryOnceStateFact[]): readonly InventoryStockPosition[] {
    return rows.map(
      /** Decode the exact selected payload before projecting it. */
      (row) => (JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition).position
    );
  }

  /** Read one positive serialized position from its item-qualified serial index. */
  async positiveSerial(
    itemId: string,
    serialId: string
  ): Promise<InventoryStockPosition | undefined> {
    const rows = this.positions(
      await this.state.facts({ recordKind: Kind.Position, itemId, serialId })
    );
    return rows.find(
      /** Find the first matching position for this bounded operation. */
      (position) =>
        compareQuantity(
          position.measurements.primary.quantity,
          zeroQuantity(position.measurements.primary.quantity.unit)
        ) > 0
    );
  }

  /** For item/subtree queries, fetch stock pages one at a time so a smaller subtree can stop this read. */
  private async *readPositionCandidatePages(
    query: Omit<InventoryOnceStateRecordQuery, 'namespaceId' | 'limit' | 'afterKey'>,
    serialIds: readonly string[] | undefined
  ): AsyncGenerator<readonly InventoryOnceStateFact[], void, void> {
    for (const serialId of serialIds ?? [undefined]) {
      /** Each allowed serial has its own record-key cursor; an empty page finishes only that serial. */
      let afterKey: string | undefined;
      while (true) {
        const page = await this.state.page({
          ...query,
          ...(serialId === undefined ? {} : { serialId }),
          ...(afterKey === undefined ? {} : { afterKey }),
          limit: 128,
        });
        if (!page.length) break;
        yield page;
        afterKey = page[page.length - 1]!.recordKey;
      }
    }
  }

  /** For item/subtree queries, fetch child pages only while the item side still has unread stock. */
  private async *readSubtreeCandidatePages(
    roots: readonly string[]
  ): AsyncGenerator<readonly string[], void, void> {
    for (const root of roots) {
      /** A root is included even when it has no parent row or children. */
      const pending = [root];
      /** Check repeats inside one root; overlapping requested roots are still a union. */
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
          const children = page.map(/** Map each selected row to its exact retained identity. */ (row) => row.recordKey);
          for (const child of children) {
            if (seen.has(child))
              throw new Error('InventoryOnce indexed placement contains a repeated child.');
            seen.add(child);
            pending.push(child);
          }
          yield children;
          afterKey = page[page.length - 1]!.recordKey;
        }
      }
    }
  }

  /** Query selected item/revision/serial/placement indexes, then use the native selector predicate. */
  private async queryIndexedPositions(
    raw: InventoryStockSelector
  ): Promise<readonly InventoryOnceIndexedPosition[]> {
    const selector = normalizeInventoryStockSelector(raw);
    const query = {
      recordKind: Kind.Position,
      itemId: selector.itemId,
      ...(selector.itemRevisionIds ? { itemRevisionIds: selector.itemRevisionIds } : {}),
    };
    // Serial selectors include negative stock rows; positiveSerial is only for unique live embodiments.
    const serialIds =
      selector.serial?.kind === InventoryOptionalIdentityConstraintKind.Allowed
        ? selector.serial.valueIds
        : undefined;
    let direct =
      selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed
        ? selector.placement.valueIds
        : selector.placementNodeIds;
    const found = new Map<string, InventoryOnceIndexedPosition>();
    /** A completed item stream already contains the rows; do not fetch them again below. */
    let selectedFromItemPages = false;
    if (selector.withinPlacementNodeIds && direct === undefined) {
      const itemPages = this.readPositionCandidatePages(query, serialIds);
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
      for (const serialId of serialIds ?? [undefined]) {
        const selectedQuery = { ...query, ...(serialId === undefined ? {} : { serialId }) };
        if (direct !== undefined) {
          for (let offset = 0; offset < direct.length; offset += 128) {
            for (const position of this.indexedPositions(
              await this.state.facts({
                ...selectedQuery,
                placementNodeIds: direct.slice(offset, offset + 128),
              })
            )) {
              found.set(inventoryStockPositionIdentity(position.position.key), position);
            }
          }
        } else {
          for (const position of this.indexedPositions(await this.state.facts(selectedQuery))) {
            found.set(inventoryStockPositionIdentity(position.position.key), position);
          }
        }
      }
    }
    const placement = selector.withinPlacementNodeIds
      ? await this.placement([
          ...new Set(
            [...found.values()].flatMap(/** Expand the retained rows represented by the selected p for this bounded operation. */ (p) =>
              p.position.key.placementNodeId ? [p.position.key.placementNodeId] : []
            )
          ),
        ])
      : emptyInventoryPlacementState();
    // Deficits consume capacity in position-identity order. Match the core's character order;
    // locale sorting can charge the same shortage against a different lot.
    const orderedPositions = [...found.entries()].sort(/** Keep results in stable persisted identity order. */ ([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    );
    const selected: InventoryOnceIndexedPosition[] = [];
    for (const [, position] of orderedPositions) {
      if (
        inventoryStockPositionMatchesNormalizedSelector(position.position.key, selector, placement)
      )
        selected.push(position);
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
      revision: this.revisionReader(),
      contentRoot: /** Supply the content root required by this indexed read or write. */ () => inventoryOnceStateRoot(this.roots, 'position'),
      position: /** Supply the position required by this indexed read or write. */ async (id) =>
        (await this.state.value<InventoryOnceIndexedPosition>(Kind.Position, id))?.position,
      positivePositionBySerial: /** Supply the positive position by serial required by this indexed read or write. */ (itemId, serialId) => this.positiveSerial(itemId, serialId),
      positionsByItem: /** Supply the positions by item required by this indexed read or write. */ async (itemId) =>
        this.positions(await this.state.facts({ recordKind: Kind.Position, itemId })),
      positionsByItemRevision: /** Supply the positions by item revision required by this indexed read or write. */ async (itemRevisionId) =>
        this.positions(
          await this.state.facts({ recordKind: Kind.Position, itemRevisionIds: [itemRevisionId] })
        ),
      positionsByPlacement: /** Supply the positions by placement required by this indexed read or write. */ async (placementNodeId) =>
        this.positions(
          await this.state.facts({ recordKind: Kind.Position, placementNodeIds: [placementNodeId] })
        ),
      queryPositions: /** Supply the query positions required by this indexed read or write. */ (selector) => this.queryPositions(selector),
      materialize: /** Supply the materialize required by this indexed read or write. */ async () =>
        createInMemoryInventorySegmentedPositionStore({
          positions: this.positions(await this.state.facts({ recordKind: Kind.Position })),
          revision: this.capturedRevision,
        }).materialize(),
    };
  }

  /** Use the same temporal postings for present and past holds, plus two revision-wide broad diagnostics. */
  private async claims(
    input: ReadInventorySegmentedStockPoolInput,
    positions: InventoryScopedStockPool['positions']
  ): Promise<readonly InventoryScopedReservationEvidence[]> {
    // Dependency planners that need only physical rows must not touch claim postings or retained history.
    if (input.physicalOnly) return [];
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

  /** Exact lot metadata for already-selected positions; reuse the indexed key batch. */
  async lotExpiryEvidence(
    positions: readonly InventoryStockPosition[]
  ): Promise<readonly (number | undefined)[]> {
    const ids = new Set<string>();
    for (const { key } of positions)
      if (key.lotId) ids.add(inventoryLotIdentity(key.itemId, key.lotId));
    const keys = [...ids];
    const facts = await this.state.factsByKeys(Kind.Lot, keys);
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
  }

  /** Build only requested signed rows, real ancestry, lot/use-by metadata and claim evidence. */
  async stockPool(input: ReadInventorySegmentedStockPoolInput): Promise<InventoryScopedStockPool> {
    const rows = await this.queryIndexedPositions(input.selector);
    const positions: InventoryScopedStockPool['positions'][number][] = [];
    const lotIds = new Set<string>();
    const anchors = new Set<string>();
    for (const { position } of rows) {
      const key = position.key;
      if (key.placementNodeId) anchors.add(key.placementNodeId);
      if (key.lotId) lotIds.add(inventoryLotIdentity(key.itemId, key.lotId));
    }
    const ancestries = new Map<string, readonly string[]>();
    const ancestorIds = new Set<string>();
    for (const anchor of anchors) {
      const ancestry = await this.ancestry(anchor);
      ancestries.set(anchor, ancestry);
      for (const id of ancestry) ancestorIds.add(id);
    }
    const lots = new Map<string, InventoryProjectedLotDefinition>();
    const missingNodes: string[] = [];
    for (const id of ancestorIds) if (!this.nodes.has(id)) missingNodes.push(id);
    const lotKeys = [...lotIds];
    // Both bounded exact-key reads are independent. Missing lot definitions
    // remain absent, just as in the previous individual lookup path.
    const [lotRows, nodeRows] = await Promise.all([
      this.state.factsByKeys(Kind.Lot, lotKeys),
      this.state.factsByKeys(Kind.PlacementDefinition, missingNodes),
    ]);
    for (let i = 0; i < lotKeys.length; i++) {
      const row = lotRows[i];
      if (row)
        lots.set(lotKeys[i]!, JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition);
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
    const metadata = new Map<string, InventoryProjectedPlacementNodeDefinition | undefined>();
    for (const id of ancestorIds) metadata.set(id, await this.node(id));
    for (const retained of rows) {
      const position = retained.position;
      const key = position.key;
      const ancestry = key.placementNodeId ? ancestries.get(key.placementNodeId)! : [];
      const lot = key.lotId ? lots.get(inventoryLotIdentity(key.itemId, key.lotId)) : undefined;
      const useBy = inventoryEffectiveUseByFromAncestry(
        lot?.definition.expiresAtEpochMs,
        ancestry,
        /** Resolve the selected typed input for this indexed operation. */
        (nodeId) => metadata.get(nodeId)?.definition.useByEpochMs
      );
      const embodied = key.serialId
        ? (
            await this.state.page({
              recordKind: Kind.PlacementDefinition,
              itemId: key.itemId,
              serialId: key.serialId,
              limit: 1,
            })
          )[0]
        : undefined;
      const definition = embodied
        ? (JSON.parse(embodied.payloadJson) as InventoryProjectedPlacementNodeDefinition)
        : undefined;
      positions.push({
        position,
        ancestry,
        ...(retained.layerStartedAtEpochMs === undefined
          ? {}
          : { layerStartedAtEpochMs: retained.layerStartedAtEpochMs }),
        ...(useBy === undefined ? {} : { effectiveUseByEpochMs: useBy }),
        ...(definition && !definition.retiredByEventId
          ? { embodiedPlacementNodeId: definition.definition.nodeId }
          : {}),
      });
    }
    return { positions, reservations: await this.claims(input, positions) };
  }

  /** Read direct-contents planning evidence through source, parent and serial indexes. */
  async directContents(
    input: ReadInventorySegmentedDirectContentsInput
  ): Promise<InventorySegmentedDirectContents> {
    const positions = await this.positionReader().positionsByPlacement(input.sourceNodeId);
    const children: InventorySegmentedDirectContents['children'][number][] = [];
    for (const nodeId of await this.children(input.sourceNodeId)) {
      const definition = await this.node(nodeId);
      const embodied = definition?.definition.embodiedBy;
      const position = embodied
        ? await this.positiveSerial(embodied.itemId, embodied.serialId)
        : undefined;
      children.push({ nodeId, ...(position ? { embodiedPosition: position } : {}) });
    }
    return {
      positions,
      children,
      destinationAncestry: await this.ancestry(input.destinationNodeId),
    };
  }
}
