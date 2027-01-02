import { expect, expectTypeOf, it, vi } from 'vitest';
import {
  createAtomicDocumentInventoryOnceDurableStorage,
  createInventoryOnceImmutableBlobStore,
  emptyInventoryOnceStateRoots,
  inventoryOncePlacementFact,
  inventoryOncePositionFact,
  inventoryOnceStateFact,
  InventoryOnceIndexedState,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicDocumentPort,
} from '../src/document-storage-api.js';
import {
  INVENTORY_ONCE_BLOB_CLASS, INVENTORY_ONCE_CHUNK_CLASS,
  inventoryOnceDurableObjectId,
} from '../src/document-storage/immutable-blob-store.js';
import { InventoryOnceImmutableStatePlanStore } from '../src/document-storage/immutable-state-plan-store.js';
import { InventoryOnceIndexedReaders } from '../src/document-storage/indexed-state-readers.js';
import { withInventoryReadSnapshot } from '../src/document-storage/read-snapshot.js';
import { applyInventoryDocumentStatePlan } from '../src/document-storage/state-plan-repair.js';
import { createInMemoryInventoryDurableStorage, type InventoryDurableStorage } from '../src/storage.js';

import { createInventoryOnce, defineInventoryCatalog, defineScalarInventoryItem, parseQuantity, stockAmount } from '../src/index.js';
import { inventoryLotIdentity, inventoryStockPositionIdentity, type InventoryStockPositionKey } from '../src/kernel.js';
import { InventoryOnceStateRecordKind as Kind } from '../src/document-storage/record-contract.js';

/** Reopen the same flat rows through honest idempotent document operations. */
function fixture() {
  const rows = new Map<string, InventoryOnceAtomicDocument>();
  const port: InventoryOnceAtomicDocumentPort = {
    ensureClass: async () => {},
    read: async (family, id) => rows.get(JSON.stringify([family, id])),
    readMany: async (family, ids) => ids.map(id => rows.get(JSON.stringify([family, id]))),
    readJournalPostings: async () => [],
    readStateRecords: async () => [],
    create: async (family, id, row) => {
      const key = JSON.stringify([family, id]);
      if (rows.has(key)) return 'existing';
      rows.set(key, { ...row });
      return 'created';
    },
    compareAndSet: async (family, id, expected, replacement) => {
      const key = JSON.stringify([family, id]);
      const old = rows.get(key);
      if (!old) return false;
      for (const [field, value] of Object.entries(expected)) if (old[field] !== value) return false;
      rows.set(key, { ...old, ...replacement });
      return true;
    },
  };
  return { rows, port };
}

it('reports deferred schema setup failures to blob operations after reopening', async () => {
  const { port } = fixture();
  const original = createInventoryOnceImmutableBlobStore({ documents: port, namespaceId: 'clinic' });
  const written = await original.put('world', { ready: true });
  const failure = new Error('storage permission denied');
  const calls: string[] = [];
  let available = false;
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async ensureClass(family) {
      calls.push(family);
      if (!available) throw failure;
    },
  };
  const reopened = createInventoryOnceImmutableBlobStore({ documents, namespaceId: 'clinic' });
  const atCreation = calls.slice();
  const failed = reopened.get(written.blobId, 'world');
  await expect(failed).rejects.toBe(failure);
  expect(atCreation).toEqual([]);
  available = true;
  await expect(reopened.get(written.blobId, 'world')).resolves.toEqual({ ready: true });
  expect(calls).toEqual([INVENTORY_ONCE_BLOB_CLASS, INVENTORY_ONCE_BLOB_CLASS, INVENTORY_ONCE_CHUNK_CLASS]);
});

it('routes deferred blob schema errors through an actual reopened durable world read', async () => {
  const { port } = fixture();
  const original = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'clinic' });
  // Complete genesis's indexed-state repair before reopening its already published head.
  const head = await original.readSegmentedStockHead();
  const failure = new Error('blob schema cannot be loaded');
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async ensureClass(family) {
      if (family === INVENTORY_ONCE_BLOB_CLASS) throw failure;
    },
  };
  const reopened = createAtomicDocumentInventoryOnceDurableStorage({ documents, namespaceId: 'clinic' });
  await expect(reopened.readSegmentedStockHead()).resolves.toEqual(head);
  await expect(reopened.readWorld()).rejects.toBe(failure);
});

it('persists JSON object and array roots, not scalar results of object serializers', async () => {
  const { port, rows } = fixture();
  const store = createInventoryOnceImmutableBlobStore({ documents: port, namespaceId: 'clinic' });
  await expect(store.put('world', new Date(0))).rejects.toThrow('JSON object or array');
  expect(rows.size).toBe(0);
  const array = await store.put('world', { toJSON: () => [{ valid: true }] });
  await expect(store.get(array.blobId, 'world')).resolves.toEqual([{ valid: true }]);
  const object = await store.put('world', { valid: true });
  // Even an ordinary identity uses exactly the storage tuple when reopened.
  expect(object.blobId).toBe(inventoryOnceDurableObjectId(JSON.stringify([
    'inventoryonce:blob:v2', 'clinic', 'world', object.digest,
  ])));
  const reader = createInventoryOnceImmutableBlobStore({ documents: port, namespaceId: 'clinic' });
  await expect(reader.get(object.blobId, 'world')).resolves.toEqual({ valid: true });
});

it('keeps a retained state manifest consistent when its input array changes during a page write', async () => {
  const { port } = fixture();
  let started!: () => void;
  const pageStarted = new Promise<void>(resolve => { started = resolve; });
  let resume!: () => void;
  const pageDelay = new Promise<void>(resolve => { resume = resolve; });
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async create(family, id, row) {
      if (family === INVENTORY_ONCE_BLOB_CLASS && row.kind === 'published-state-plan-page-v1') {
        started();
        await pageDelay;
      }
      return port.create(family, id, row);
    },
  };
  const store = new InventoryOnceImmutableStatePlanStore<string, { root: string }>(
    createInventoryOnceImmutableBlobStore({ documents, namespaceId: 'clinic' }),
  );
  const rows = ['selected'];
  const plan = { roots: { root: 'stock' }, rows };
  const pending = store.put(plan);
  try {
    await Promise.race([pageStarted, pending.then(() => { throw new Error('Plan finished before the page write.'); })]);
    rows.push('after-entry');
    plan.roots.root = 'advanced';
  } finally {
    resume();
  }
  const reference = await pending;
  const manifest = await store.readManifest(reference.blobId);
  expect(manifest.rowCount).toBe(1);
  expect(manifest.roots).toEqual({ root: 'stock' });
  expect(manifest.pages).toHaveLength(1);
  await expect(store.readPage(manifest.pages[0]!)).resolves.toEqual({ rows: ['selected'] });
});

it('requires a complete projector for any declared host-owned fact kind', () => {
  type EventOnly = { readonly factKinds: readonly ['host']; projectEvent(): Promise<never[]> };
  expectTypeOf<EventOnly>().not.toExtend<import('../src/document-storage-api.js').InventoryOnceDocumentExtension>();
});

it('uses only index columns from another typed fact', () => {
  const prior = { ...inventoryOnceStateFact('previous', 'a', 'before', { activeThrough: 0, itemId: 'supply' }), present: false };
  const replacement = inventoryOnceStateFact('current', 'b', 'after', prior);
  expect(replacement).toMatchObject({ recordKind: 'current', recordKey: 'b', present: true, payloadJson: '"after"',
    activeThrough: 0, itemId: 'supply', serialId: '' });
});

it('joins the started sibling chunk writes on failure before a retry can start', async () => {
  const { port } = fixture();
  let resume!: () => void;
  const delay = new Promise<void>(resolve => { resume = resolve; });
  const failure = Error('unavailable chunk');
  const manifests: string[] = [];
  let completedSiblings = 0;
  const documents: InventoryOnceAtomicDocumentPort = { ...port,
    async create(family, id, row) {
      if (family === INVENTORY_ONCE_CHUNK_CLASS) {
        if (row.chunkIndex === 0) throw failure;
        await delay;
        completedSiblings++;
      } else if (family === INVENTORY_ONCE_BLOB_CLASS) manifests.push(id);
      return port.create(family, id, row);
    },
  };
  const store = createInventoryOnceImmutableBlobStore({ documents, namespaceId: 'clinic' });
  // Two hundred KB creates two chunks; observe rejection at the caller, before any retry.
  const outcome = store.put('world', { text: 'a'.repeat(200_000) }).then(() => undefined, error => ({
    error, completedSiblings,
  }));
  await new Promise<void>(resolve => setImmediate(resolve));
  resume();
  expect(await outcome).toEqual({ error: failure, completedSiblings: 1 });
  expect(manifests).toEqual([]);
});

it('reads an indexed subtree with more direct children than an invocation can spread', async () => {
  const { port } = fixture();
  const namespaceId = 'ward';
  const count = 160_000;
  /** Emit an ordered port page, with one exact parent scope and no retained leaf rows. */
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async readStateRecords(input) {
      if (input.parentNodeId !== 'root') return [];
      const start = input.afterKey === undefined ? 0 : Number(input.afterKey) + 1;
      const rows: InventoryOnceAtomicDocument[] = [];
      for (let i = start; i < Math.min(count, start + input.limit); i++) {
        const key = String(i).padStart(6, '0');
        rows.push({
          ...inventoryOncePlacementFact({ nodeId: key, parentNodeId: 'root', createdByEventId: 'placement' }),
          namespaceId, revision: 1,
        });
      }
      return rows;
    },
  };
  const readers = new InventoryOnceIndexedReaders(
    new InventoryOnceIndexedState(documents, namespaceId), 1, emptyInventoryOnceStateRoots(), async () => 1,
  );
  const subtree = await readers.subtree('root');
  expect(subtree).toHaveLength(count + 1);
  expect(subtree[0]).toBe('root');
  expect(subtree[1]).toBe('000000');
  expect(subtree[subtree.length - 1]).toBe('159999');
});

it('requires all advertised reads on the individually fenced fallback', async () => {
  const full = createInMemoryInventoryDurableStorage();
  // An adapter can legitimately implement the base writes and selected indexed reads only.
  const partial: InventoryDurableStorage = new Proxy(full, {
    get(target, key) {
      if (key === 'readPlacementSegment' || key === 'withInventoryReadSnapshot') return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let called = false;
  await expect(withInventoryReadSnapshot(partial, async () => { called = true; })).rejects.toThrow('indexed stock planning');
  expect(called).toBe(false);
  await expect(withInventoryReadSnapshot(full, async snapshot => {
    const head = await snapshot.readSegmentedStockHead();
    await snapshot.readPlacementSegment();
    return head.worldRevision;
  })).resolves.toBe(0);
});

it('repairs inline rows declaring an absent page list without reading pages', async () => {
  const plan = { roots: { root: 'a' }, rows: ['fact'], pages: undefined };
  const writes: string[] = [];
  await applyInventoryDocumentStatePlan({
    revision: 3,
    expectedRootsJson: JSON.stringify(plan.roots),
    plan,
    readPage: async () => { throw new Error('wrong variant'); },
    beforeApply: async (revision, page, rows) => { writes.push([revision, page, rows[0]].join(':')); },
    apply: async (revision, _roots, rows) => { writes.push([revision, rows[0]].join(':')); },
  });
  expect(writes).toEqual(['3:0:fact', '3:fact']);
});

it('represents deliberate JSON null as a present fact', () => {
  expectTypeOf<undefined>().not.toMatchTypeOf<Parameters<typeof inventoryOnceStateFact>[2]>();
  expect(inventoryOnceStateFact('host', 'null-fact', null)).toMatchObject({ present: true, payloadJson: 'null' });
});

/** Count real parent requests, including requests that hit the existing promise cache. */
class CountedIndexedReaders extends InventoryOnceIndexedReaders {
  relationReads = 0;
  override relation(nodeId: string) {
    this.relationReads++;
    return super.relation(nodeId);
  }
}

it('reads a nested physical pool with one parent step per node and correct lazy expiry paths', async () => {
  const { port, rows } = fixture();
  const namespaceId = 'pool';
  const count = 256;
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async readStateRecords(input) {
      const selected: InventoryOnceAtomicDocument[] = [];
      for (const row of rows.values())
        if (row.namespaceId === input.namespaceId && row.recordKind === input.recordKind &&
            row.present === true && typeof row.recordKey === 'string' &&
            (input.itemId === undefined || input.itemId === row.itemId) &&
            (input.afterKey === undefined || input.afterKey < row.recordKey)) selected.push(row);
      selected.sort((a, b) => String(a.recordKey) < String(b.recordKey) ? -1 : 1);
      return selected.slice(0, input.limit);
    },
  };
  const state = new InventoryOnceIndexedState(documents, namespaceId);
  const roots = emptyInventoryOnceStateRoots();
  const facts = [];
  const id = (index: number) => String(index).padStart(5, '0');
  for (let index = 0; index < count; index++) {
    const nodeId = id(index);
    if (index > 0) facts.push(inventoryOncePlacementFact({
      nodeId, parentNodeId: id(index - 1), createdByEventId: 'move-' + nodeId,
    }));
    if (index === 0 || index === count - 2) {
      const useByEpochMs = index === 0 ? 300 : 150;
      facts.push(inventoryOnceStateFact(Kind.PlacementDefinition, nodeId, {
        definition: { nodeId, category: 'room', useByEpochMs, openedAtEpochMs: 1 }, rootEventId: 'node-' + nodeId,
      }));
    }
    const key: InventoryStockPositionKey = {
      itemId: 'item', itemRevisionId: 'v1', placementNodeId: nodeId,
      lotId: index === count - 1 ? 'short' : 'long',
    };
    facts.push(inventoryOncePositionFact(inventoryStockPositionIdentity(key), {
      position: { key, measurements: { primary: { axisId: 'pieces', quantity: parseQuantity('1', 'piece') }, independent: [] } },
      layerStartedAtEpochMs: index + 10,
    }));
  }
  for (const [lotId, expiresAtEpochMs] of [['long', 400], ['short', 100]] as const)
    facts.push(inventoryOnceStateFact(Kind.Lot, inventoryLotIdentity('item', lotId), {
      definition: { itemId: 'item', lotId, expiresAtEpochMs }, rootEventId: 'lot-' + lotId,
    }));
  await state.apply({ roots, rows: facts }, 1);
  const readers = new CountedIndexedReaders(state, 1, roots, async () => 1);
  const pool = await readers.stockPool({
    selector: { itemId: 'item' }, itemRevisionId: 'v1', reservationAtEpochMs: 0, physicalOnly: true,
  });
  const byAnchor = new Map(pool.positions.map(row => [row.position.key.placementNodeId, row]));
  const middle = byAnchor.get(id(10))!;
  const nearLeaf = byAnchor.get(id(count - 2))!;
  const leaf = byAnchor.get(id(count - 1))!;
  expect(pool.positions).toHaveLength(count);
  expect(pool.reservations).toEqual([]);
  expect([middle.effectiveUseByEpochMs, nearLeaf.effectiveUseByEpochMs, leaf.effectiveUseByEpochMs]).toEqual([300, 150, 100]);
  expect(leaf.layerStartedAtEpochMs).toBe(count + 9);
  expect(readers.relationReads).toBe(count);
  expect(Object.getOwnPropertyDescriptor(leaf, 'ancestry')?.get).toBeTypeOf('function');
  expect(leaf.ancestry).toHaveLength(count);
  expect(leaf.ancestry.slice(0, 2)).toEqual([id(count - 1), id(count - 2)]);
  expect(leaf.ancestry[count - 1]).toBe(id(0));
  expect(leaf.ancestry).toBe(leaf.ancestry);
  expect(readers.relationReads).toBe(count);
});

it.each([false, true])('reads every completed subtree once for overlapping stock roots and keeps disjoint roots (inside-first: %s)', async insideFirst => {
  const { port, rows } = fixture();
  const namespaceId = 'overlapping-placements';
  const count = 32;
  const id = (index: number) => 'chain-' + String(insideFirst ? count - 1 - index : index).padStart(2, '0');
  const scopes = Array.from({ length: count }, (_, index) => id(index));
  const placementReads: string[] = [];
  let openItemReads = 0;
  let positionRows: readonly InventoryOnceAtomicDocument[] = [];
  const children = new Map<string, InventoryOnceAtomicDocument[]>();
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async readStateRecords(input) {
      if (input.recordKind === Kind.Placement) {
        const parent = input.parentNodeId!;
        placementReads.push(parent);
        return (children.get(parent) ?? []).filter(row => input.afterKey === undefined || input.afterKey < String(row.recordKey)).slice(0, 1);
      }
      if (input.placementNodeIds === undefined) openItemReads++;
      // The document contract allows a native short page. Return one row while the other index races it.
      const row = positionRows.find(row =>
        (input.afterKey === undefined || input.afterKey < String(row.recordKey)) &&
        (input.placementNodeIds === undefined || input.placementNodeIds.includes(String(row.placementNodeId))));
      return row === undefined ? [] : [row];
    },
  };
  const state = new InventoryOnceIndexedState(documents, namespaceId);
  const roots = emptyInventoryOnceStateRoots();
  const facts = scopes.slice(1).map((nodeId, index) => inventoryOncePlacementFact({
    nodeId, parentNodeId: scopes[index]!, createdByEventId: 'move-' + nodeId,
  }));
  facts.push(inventoryOncePlacementFact({
    nodeId: 'independent-child', parentNodeId: 'independent', createdByEventId: 'move-independent',
  }));
  const positionAt = (placementNodeId: string, lotId: string) => {
    const key: InventoryStockPositionKey = { itemId: 'item', itemRevisionId: 'v1', placementNodeId, lotId };
    return inventoryOncePositionFact(inventoryStockPositionIdentity(key), {
      position: { key, measurements: { primary: { axisId: 'pieces', quantity: parseQuantity('1', 'piece') }, independent: [] } },
    });
  };
  facts.push(positionAt(id(count - 1), 'selected-chain'), positionAt('independent-child', 'selected-disjoint'));
  for (let index = 0; index < count * count + count + 5; index++) facts.push(positionAt('unselected', 'lot-' + index));
  await state.apply({ roots, rows: facts }, 1);
  positionRows = [...rows.values()].filter(row => row.recordKind === Kind.Position).sort((left, right) =>
    String(left.recordKey) < String(right.recordKey) ? -1 : 1);
  for (const row of rows.values()) {
    if (row.recordKind !== Kind.Placement) continue;
    const parent = String(row.parentNodeId);
    children.set(parent, [row]);
  }
  const reader = new InventoryOnceIndexedReaders(state, 1, roots, async () => 1);
  const positions = await reader.queryPositions({ itemId: 'item', withinPlacementNodeIds: [...scopes, 'independent'] });
  expect(positions.map(row => row.key.lotId).sort()).toEqual(['selected-chain', 'selected-disjoint']);
  expect(placementReads).toHaveLength(2 * count + 2);
  expect(openItemReads).toBe(count + 3);
});

it('loads qualified dimensions only for matching revisions in a real mixed reservation frontier', async () => {
  const a = defineScalarInventoryItem({
    itemId: 'a', revisionId: 'a-v1', unit: 'piece',
    qualifiedDimensions: [{ dimensionId: 'grade', description: 'Quality grade' }],
  });
  const b = defineScalarInventoryItem({ itemId: 'b', revisionId: 'b-v1', unit: 'piece' });
  const catalog = defineInventoryCatalog({ itemRevisions: [a, b], activeItemRevisionIds: { a: 'a-v1', b: 'b-v1' } });
  const reference = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage: reference, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.catalog.publish({ operationId: 'catalog', occurredAtEpochMs: 1 });
  await inventory.placement.define({
    operationId: 'room', occurredAtEpochMs: 2, nodeId: 'room', placementNode: { category: 'room', acceptsPlacement: true },
  });
  await inventory.stock.receive({
    operationId: 'receive-a', occurredAtEpochMs: 3, amount: stockAmount('2', 'piece'),
    to: { itemId: 'a', placementNodeId: 'room' },
  });
  await inventory.stock.receive({
    operationId: 'receive-b', occurredAtEpochMs: 3, amount: stockAmount('2', 'piece'),
    to: { itemId: 'b', placementNodeId: 'room' },
  });
  await inventory.reservations.reserve({
    reservationId: 'claim-a', operationId: 'claim-a', itemRevisionId: 'a-v1',
    selector: { itemId: 'a' }, requested: parseQuantity('1', 'piece'), createdAtEpochMs: 4,
  });
  const initialWorld = await reference.readWorld();
  const { port } = fixture();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'claims', initialWorld });
  await storage.readSegmentedStockHead();
  const revisions = vi.spyOn(storage, 'readInventoryCatalogRecords');
  const positions = Object.values(initialWorld.projection.positions).map(position => ({
    position: position.key, ancestry: ['room'],
  }));
  const result = await storage.querySegmentedReservations({ atEpochMs: 5, itemRevisionId: 'a-v1', positions });
  expect(result.operations.map(operation => operation.reservationId)).toEqual(['claim-a']);
  const definitionKeys = revisions.mock.calls.flatMap(([input]) => input.keys.map(key => key.id));
  expect(definitionKeys).toEqual(['a-v1']);
  revisions.mockClear();
  await expect(storage.querySegmentedReservations({
    atEpochMs: 5, itemRevisionId: 'a-v1', positions: positions.filter(row => row.position.itemRevisionId === 'b-v1'),
  })).resolves.toEqual({ operations: [] });
  expect(revisions).not.toHaveBeenCalled();
});
