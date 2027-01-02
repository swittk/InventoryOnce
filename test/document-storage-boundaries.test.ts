import { describe, expect, it, vi } from 'vitest';
import { createInventoryOnce, InventoryAllocationMethod, defineInventoryCatalog, defineInventoryTransformation, defineScalarInventoryItem, InventoryEventQueryDirection, InventoryCountStatus, InventoryDeficitPolicy, InventoryReservationStatus, InventoryTraceabilityNodeKind, parseQuantity, stockAmount, type InventoryOnceCorrectInput, type InventoryOnceHistoricalRepairInput, type InventoryOnceOpeningReplacementInput } from '../src/index.js';
import { createInventoryReceiptEvent, inventoryStockPositionIdentity } from '../src/kernel.js';
import { applyInventoryMigrationPlan, defineInventoryMigration, dryRunInventoryMigration, resumeInventoryMigrationManifest } from '../src/migrations-api.js';
import { INVENTORY_ONCE_HEAD_CLASS, INVENTORY_ONCE_HISTORY_CLASS } from '../src/document-storage-api.js';
import { canonicalForwardingStorage, clockAt, createTabletCatalog, createTestInventory, loosePosition, time0, time1 } from './test-fixtures.js';
import {
  INVENTORY_EMPTY_CATALOG_ROOT,
  InventoryCatalogQueryIndex,
  InventoryCatalogRevisionConflictError,
  InventoryStorageWriteStage,
  InventoryWorldRevisionConflictError,
  resumeInventoryDurableOperation,
  type BeginInventoryDurableOperationInput,
} from '../src/storage-api.js';
import {
  createAtomicDocumentInventoryOnceDurableStorage,
  AtomicDocumentInventoryOnceDurableStorage,
  createInventoryOnceImmutableBlobStore,
  InventoryOnceHistoryKind,
  InventoryOnceStateRecordKind,
  InventoryOncePublicationDocuments,
  emptyInventoryOnceStateRoots,
  InventoryOnceAtomicCreateResult,
  InventoryOnceIndexedState,
  inventoryOncePlacementFact,
  inventoryOncePositionFact,
  inventoryOnceStateFact,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicDocumentPort,
  type InventoryOnceDocumentExtension,
} from '../src/document-storage-api.js';
import { inventoryOnceStatePlan, inventoryOnceStatePlanFromWorlds } from '../src/document-storage/indexed-state.js';
import { InventoryOnceIndexedReaders } from '../src/document-storage/indexed-state-readers.js';
import { INVENTORY_ONCE_WORLD_DELTA_FAMILY } from '../src/document-storage/world-delta-documents.js';
import { withInventoryReadSnapshot } from '../src/document-storage/read-snapshot.js';

/** Port returning one persisted row per page, with an optional first compact CAS miss. */
function shortPagePort() {
  /** Persist rows by family and id across independent adapters and cold reopens. */
  const rows = new Map<string, InventoryOnceAtomicDocument>();
  const fail = {
    /** Lose the next compact append after its immutable row has been staged. */
    compactOnce: false,
  };
  /** Share the same primary rows for exact reads, indexed pages and conditional writes. */
  const port: InventoryOnceAtomicDocumentPort = {
    /** The in-memory map needs no physical schema setup. */
    ensureClass: async () => {},
    /** Look up one exact document, including unpublished immutable evidence. */
    read: async (family, id) => rows.get(JSON.stringify([family, id])),
    /** Preserve input order and missing slots across a batch. */
    readMany: async (family, ids) => ids.map(id => rows.get(JSON.stringify([family, id]))),
    /** Select the requested resource postings in inclusive journal sequence order. */
    readJournalPostings: async (query) => {
      const selected = [];
      for (const row of rows.values()) {
        if (row.namespaceId === query.namespaceId && typeof row.resourceKey === 'string' &&
            query.resourceKeys.includes(row.resourceKey) && typeof row.recordSequence === 'number' &&
            row.recordSequence >= query.from && row.recordSequence <= query.through) selected.push(row);
      }
      selected.sort((a, b) => query.direction * (Number(a.recordSequence) - Number(b.recordSequence)));
      return selected.slice(0, query.limit);
    },
    /** Filter before taking one row so a short page never skips a matching identity. */
    readStateRecords: async (input) => {
      const selected = [];
      for (const row of rows.values()) {
        if (row.namespaceId !== input.namespaceId || row.recordKind !== input.recordKind ||
            row.present !== true || typeof row.recordKey !== 'string' ||
            input.afterKey !== undefined && row.recordKey <= input.afterKey ||
            input.beforeKey !== undefined && row.recordKey >= input.beforeKey ||
            input.countSourceKey !== undefined && row.countSourceKey !== input.countSourceKey ||
            input.parentNodeId !== undefined && input.parentNodeId !== row.parentNodeId ||
            input.placementNodeIds && !input.placementNodeIds.includes(String(row.placementNodeId)) ||
            input.itemId !== undefined && input.itemId !== row.itemId ||
            input.itemIds && !input.itemIds.includes(String(row.itemId)) ||
            input.lotIdentities && !input.lotIdentities.includes(String(row.lotIdentity)) ||
            input.hasUseBy && row.hasUseBy !== true ||
            input.activeHolder && row.activeHolder !== true ||
            input.parentNodeIds && !input.parentNodeIds.includes(String(row.parentNodeId)) ||
            input.itemRevisionIds && !input.itemRevisionIds.includes(String(row.itemRevisionId)) ||
            input.serialIds !== undefined && !input.serialIds.includes(String(row.serialId)) ||
            input.positionIds && !input.positionIds.includes(String(row.positionId)) ||
            input.genealogyFromNodeIdentity !== undefined && input.genealogyFromNodeIdentity !== row.genealogyFromNodeIdentity ||
            input.activeAt !== undefined && !(Number(row.activeFrom) <= input.activeAt && input.activeAt < Number(row.activeThrough))) continue;
        selected.push(row);
      }
      selected.sort((a, b) => String(a.recordKey) < String(b.recordKey) ? -1 : 1);
      return selected.slice(0, Math.min(1, input.limit));
    },
    /** Keep the first immutable value when a peer creates the same key. */
    create: async (family, id, row) => {
      const key = JSON.stringify([family, id]);
      if (rows.has(key)) return InventoryOnceAtomicCreateResult.Existing;
      rows.set(key, { ...row });
      return InventoryOnceAtomicCreateResult.Created;
    },
    /** Replace only the supplied columns if every captured value still matches. */
    compareAndSet: async (family, id, expected, replacement) => {
      const key = JSON.stringify([family, id]);
      const old = rows.get(key);
      if (!old) return false;
      for (const [field, value] of Object.entries(expected)) if (old[field] !== value) return false;
      // Drop just the unfenced append. A staged publication also sets worldPublished.
      if (fail.compactOnce && family === INVENTORY_ONCE_HEAD_CLASS &&
          typeof replacement.worldDeltaHeadId === 'string' && replacement.worldPublished === undefined) {
        fail.compactOnce = false;
        return false;
      }
      rows.set(key, { ...old, ...replacement });
      return true;
    },
  };
  return { rows, port, fail };
}

it('starts even a short page at the first matching revision', async () => {
  const { port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'filtered');
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [
    inventoryOnceStateFact('versions', 'a', 1, { itemId: 'item', itemRevisionId: 'first' }),
    inventoryOnceStateFact('versions', 'b', 2, { itemId: 'item', itemRevisionId: 'second' }),
  ] }, 1);
  expect((await state.facts({ recordKind: 'versions', itemId: 'item', itemRevisionIds: ['second'] }))
    .map(row => row.recordKey)).toEqual(['b']);
});

it('returns each position once when a captured query repeats a revision', async () => {
  const { port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'repeated');
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [
    inventoryOncePositionFact('a', { position: {
      key: { itemId: 'item', itemRevisionId: 'first', placementNodeId: 'shelf' }, measurements: { primary: { axisId: 'piece', quantity: parseQuantity('1', 'piece') }, independent: [] },
    } }),
  ] }, 1);
  expect((await state.planningState().facts({
    recordKind: InventoryOnceStateRecordKind.Position, itemId: 'item', itemRevisionIds: ['first', 'first'],
  })).map(row => row.recordKey)).toEqual(['a']);
});

it('keeps record-key order when a captured query names several revisions', async () => {
  const { port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'ordered');
  /** Store one piece of the item under this row key and revision. */
  const row = (key: string, itemRevisionId: string) => inventoryOncePositionFact(key, { position: {
    key: { itemId: 'item', itemRevisionId, placementNodeId: 'shelf' }, measurements: { primary: { axisId: 'piece', quantity: parseQuantity('1', 'piece') }, independent: [] },
  } });
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [row('a', 'first'), row('b', 'second'), row('c', 'first')] }, 1);
  const query = { recordKind: InventoryOnceStateRecordKind.Position, itemId: 'item', itemRevisionIds: ['second', 'first'] };
  for (const reader of [state, state.planningState()])
    expect((await reader.facts(query)).map(fact => fact.recordKey)).toEqual(['a', 'b', 'c']);
});

it('pages until exhaustion and applies a transferred fact under the local namespace and revision', async () => {
  const { rows, port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'local');
  const relocated = { ...inventoryOnceStateFact('host-kind', 'a', { count: 1 }), namespaceId: 'previous', revision: 99 };
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [relocated, inventoryOnceStateFact('host-kind', 'b', { count: 2 })] }, 1);
  expect((await state.facts({ recordKind: 'host-kind' })).map(row => row.recordKey)).toEqual(['a', 'b']);
  expect([...rows.values()].find(row => row.recordKey === 'a')).toMatchObject({ namespaceId: 'local', revision: 1 });
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [inventoryOnceStateFact('host-kind', 'a', { count: 3 })] }, 2);
  expect(await state.value('host-kind', 'a')).toEqual({ count: 3 });
});

it('intersects exact placements and selected subtrees without walking the same shelf for each lot', async () => {
  const { port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'shared-shelf');
  const roots = emptyInventoryOnceStateRoots();
  const depth = 32;
  const node = (i: number) => 'shelf-' + i;
  const rows = [];
  for (let i = 1; i <= depth; i++) rows.push(inventoryOncePlacementFact({
    nodeId: node(i), parentNodeId: node(i - 1), createdByEventId: 'move',
  }));
  for (let i = 0; i < 66; i++) {
    const placementNodeId = i < 64 ? node(depth) : i === 64 ? 'outside' : node(1);
    const key = { itemId: 'item', itemRevisionId: 'v1', lotId: 'lot-' + i, placementNodeId };
    rows.push(inventoryOncePositionFact(inventoryStockPositionIdentity(key), { position: {
      key, measurements: { primary: { axisId: 'piece', quantity: parseQuantity('1', 'piece') }, independent: [] },
    } }));
  }
  await state.apply({ rows, roots }, 1);
  let parentSteps = 0;
  class Counted extends InventoryOnceIndexedReaders {
    /** Count every ancestor edge inspected by the public selector. */
    override async relation(id: string) {
      const relation = await super.relation(id);
      return relation && { ...relation, get parentNodeId() { parentSteps++; return relation.parentNodeId; } };
    }
  }
  const reader = new Counted(state, 1, roots, async () => 1);
  const found = await reader.queryPositions({ itemId: 'item', placementNodeIds: [node(depth), 'outside'],
    withinPlacementNodeIds: ['absent-a', 'absent-b', node(0)] });
  expect(found).toHaveLength(64);
  expect(found.every(position => position.key.placementNodeId === node(depth))).toBe(true);
  expect(parentSteps).toBeLessThanOrEqual(depth + 1);
});

it('retains reserved JavaScript identifiers as actual placement identities', async () => {
  const { port } = shortPagePort();
  const roots = emptyInventoryOnceStateRoots();
  const state = new InventoryOnceIndexedState(port, 'placement');
  await state.apply({ roots, rows: [
    inventoryOncePlacementFact({ nodeId: 'constructor', parentNodeId: 'room', createdByEventId: 'move' }),
    inventoryOncePlacementFact({ nodeId: '__proto__', parentNodeId: 'constructor', createdByEventId: 'move' }),
  ] }, 1);
  const materialized = await new InventoryOnceIndexedReaders(state, 1, roots, async () => 1).placement();
  expect(materialized.childNodeIdsByParentNodeId.constructor).toEqual(['__proto__']);
  expect(materialized.relationByNodeId.__proto__).toMatchObject({ nodeId: '__proto__', parentNodeId: 'constructor' });
});

it('invokes extension methods with their receiver and expires escaped snapshot readers', async () => {
  const { port } = shortPagePort();
  const extension = {
    /** The projector looks up its kind through its receiver. */
    factKinds: ['host-kind'] as const,
    /** Read the receiver's exact declared kind to prove the hook retains its receiver. */
    projectWorld() { return [inventoryOnceStateFact(this.factKinds[0], 'configuration', { enabled: true })]; },
  };
  const storage = createAtomicDocumentInventoryOnceDurableStorage({
    documents: port, namespaceId: 'extension', extension,
  });
  const escaped = await withInventoryReadSnapshot(storage, async snapshot => ({
    snapshot, position: await snapshot.readPositionSegment(), placement: await snapshot.readPlacementSegment(),
    initial: await snapshot.readSegmentedStockHead(),
  }));
  expect(escaped.initial.worldRevision).toBe(0);
  expect(() => escaped.snapshot.readSegmentedStockHead()).toThrow('expired');
  expect(() => escaped.position.contentRoot()).toThrow('expired');
  expect(() => escaped.placement.parentNodeId('any')).toThrow('expired');
  const state = new InventoryOnceIndexedState(port, 'extension');
  expect(await state.value('host-kind', 'configuration')).toEqual({ enabled: true });
});

it('stores equal immutable JSON under both delimiter-containing blob identities', async () => {
  const { port } = shortPagePort();
  const first = createInventoryOnceImmutableBlobStore({ documents: port, namespaceId: 'north' });
  const second = createInventoryOnceImmutableBlobStore({ documents: port, namespaceId: 'north:retail' });
  const value = { version: 1 };
  const a = await first.put('retail:catalog', value);
  const b = await second.put('catalog', value);
  expect(a.blobId).not.toBe(b.blobId);
  expect(await first.get(a.blobId, 'retail:catalog')).toEqual(value);
  expect(await second.get(b.blobId, 'catalog')).toEqual(value);
  await expect(first.get(b.blobId, 'retail:catalog')).rejects.toThrow();
});

it('keeps actual operation receipts apart across independent colon-containing identities', async () => {
  const { port } = shortPagePort();
  const left = new InventoryOncePublicationDocuments(port, 'clinic', 'head-left', async () => { throw new Error('not used'); }, async head => head);
  const right = new InventoryOncePublicationDocuments(port, 'clinic:operation:x', 'head-right', async () => { throw new Error('not used'); }, async head => head);
  const kind = InventoryOnceHistoryKind.Operation;
  await left.writeTerminalReceipt({ kind, entityId: 'x:operation:y', intent: 'one', state: 'completed', payload: { revision: 1 } });
  await right.writeTerminalReceipt({ kind, entityId: 'y', intent: 'two', state: 'completed', payload: { revision: 2 } });
  expect(await left.readTerminalReceipt(kind, 'x:operation:y')).toEqual({ revision: 1 });
  expect(await right.readTerminalReceipt(kind, 'y')).toEqual({ revision: 2 });
});

it('recovers a staged retry after a speculative append loses CAS and rejects duplicate event IDs', async () => {
  const { port, fail } = shortPagePort();
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v1', unit: 'piece' })],
    activeItemRevisionIds: { item: 'item-v1' },
  });
  const namespaceId = 'append-race';
  const fast = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const inventory = createInventoryOnce({ storage: fast, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.catalog.publish({ operationId: 'catalog', occurredAtEpochMs: 1 });
  await inventory.placement.define({ operationId: 'location', occurredAtEpochMs: 2, nodeId: 'source',
    placementNode: { category: 'room', acceptsPlacement: true } });
  const before = await fast.readSegmentedStockHead();
  expect((await fast.readInventoryCatalogSnapshot(before.catalogRoot)).digest).toEqual(catalog.digest);
  const command = { catalog, operationId: 'movement', occurredAtEpochMs: 3,
    to: { itemId: 'item', itemRevisionId: 'item-v1', placementNodeId: 'source' }, amount: stockAmount('1', 'piece') };
  const original = createInventoryReceiptEvent(command);
  const draft = { catalogRoot: before.catalogRoot, operationId: command.operationId, intentFingerprint: 'same-intent',
    event: original, recordedAtEpochMs: 21, deficitPolicy: InventoryDeficitPolicy.Reject };
  fail.compactOnce = true;
  expect(await fast.commitSegmentedStockEvent(draft)).toBeUndefined();
  expect(fail.compactOnce).toBe(false);
  const staged = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId, failpoint: () => {} });
  expect(await staged.commitSegmentedStockEvent({ ...draft, recordedAtEpochMs: 22 })).toMatchObject({ recordedAtEpochMs: 22, replayed: false });
  const another = createInventoryReceiptEvent({ ...command, operationId: 'another' });
  await expect(fast.commitSegmentedStockEvent({ ...draft, operationId: 'another',
    intentFingerprint: 'different-intent', event: { ...another, eventId: original.eventId } })).rejects.toThrow('eventId already belongs');
  expect((await fast.readSegmentedStockHead()).recordSequence).toBe(before.recordSequence + 1);
  expect((await fast.readOperation('movement'))?.event?.eventId).toBe(original.eventId);
  expect(Object.values((await fast.readWorld()).projection.positions)).toHaveLength(1);

  let rotated = false;
  const reader = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async readStateRecords(input) {
      const rows = await port.readStateRecords(input);
      if (!rotated && rows.length && input.placementNodeIds?.includes('source')) {
        rotated = true;
        await inventory.stock.receive({ operationId: 'peer-receipt', occurredAtEpochMs: 4, to: command.to,
          amount: stockAmount('1', 'piece') });
      }
      return rows;
    },
  } });
  const snapshot = await reader.readSegmentedDirectContents({ sourceNodeId: 'source', destinationNodeId: 'destination' });
  expect(rotated).toBe(true);
  expect(snapshot.positions).toHaveLength(1);
  expect(snapshot.positions[0]?.measurements.primary.quantity.amountMinor).toBe(2);

  const interrupted = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.PublishWorld && timing === 'before') throw new Error('paused after staging');
    },
  });
  const id = 'staged-inflight';
  const base = (await fast.readSegmentedStockHead()).worldRevision;
  const older = createInventoryReceiptEvent({ ...command, operationId: id, occurredAtEpochMs: 5 });
  await expect(interrupted.commitSegmentedStockEvent({ ...draft, operationId: id, intentFingerprint: 'staged-intent',
    event: older, recordedAtEpochMs: 25 })).rejects.toThrow('paused after staging');
  expect((await fast.complete(id)).worldRevision).toBe(base + 1);
  expect((await fast.readOperation(id))?.event?.eventId).toBe(older.eventId);

  const abortId = 'peer-abort';
  const pending = createInventoryReceiptEvent({ ...command, operationId: abortId, occurredAtEpochMs: 6 });
  await expect(interrupted.commitSegmentedStockEvent({ ...draft, operationId: abortId, intentFingerprint: 'abort-intent',
    event: pending, recordedAtEpochMs: 26 })).rejects.toThrow('paused after staging');
  let abortedWhileClaiming = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async compareAndSet(family, objectId, expected, replacement) {
      const claimed = await port.compareAndSet(family, objectId, expected, replacement);
      if (!abortedWhileClaiming && claimed && family === INVENTORY_ONCE_HEAD_CLASS &&
          expected.fenceId === abortId && replacement.abortClaimed === true) {
        abortedWhileClaiming = true;
        await fast.abort(abortId);
      }
      return claimed;
    },
  } });
  const outcome = await racer.abort(abortId);
  expect(abortedWhileClaiming).toBe(true);
  expect(outcome).toEqual(await fast.abort(abortId));
  expect((await fast.readSegmentedStockHead()).worldRevision).toBe(base + 1);
});

/** Publish the catalogue and placement; return an eligible receipt still to commit. */
async function compactInventoryFixture(namespaceId: string, documents: InventoryOnceAtomicDocumentPort) {
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v1', unit: 'piece' })],
    activeItemRevisionIds: { item: 'item-v1' },
  });
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents, namespaceId });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.catalog.publish({ operationId: 'catalog', occurredAtEpochMs: 1 });
  await inventory.placement.define({ operationId: 'location', occurredAtEpochMs: 2, nodeId: 'source',
    placementNode: { category: 'room', acceptsPlacement: true } });
  const head = await storage.readSegmentedStockHead();
  const operationId = 'compact-operation';
  const event = createInventoryReceiptEvent({ catalog, operationId, occurredAtEpochMs: 3,
    to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('1', 'piece') });
  return { storage, catalog, head, draft: {
    catalogRoot: head.catalogRoot, operationId, intentFingerprint: 'same-intent',
    event, recordedAtEpochMs: 21, deficitPolicy: InventoryDeficitPolicy.Reject,
  } };
}

it('shares exact world reads, retries transient failures and checks only the new immutable suffix', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'shared-world';
  const { storage, draft, head } = await compactInventoryFixture(namespaceId, port);
  const failure = new Error('delta temporarily unavailable');
  /** Count physical delta loads independently of the publisher and the cold verifier. */
  const reads: string[] = [];
  let fail = true;
  const reader = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Fail the first materialization before any partial result can be cached. */
    async read(family, id) {
      if (family === INVENTORY_ONCE_WORLD_DELTA_FAMILY) {
        reads.push(id);
        if (fail) throw failure;
      }
      return port.read(family, id);
    },
  } });
  await reader.readSegmentedStockHead();
  await expect(reader.readWorld()).rejects.toBe(failure);
  fail = false;
  reads.length = 0;
  const [before, same] = await Promise.all([reader.readWorld(), reader.readWorld()]);
  expect(before).toBe(same);
  expect(before.revision).toBe(head.worldRevision);
  expect(reads.length).toBeGreaterThan(0);
  expect(new Set(reads).size).toBe(reads.length);
  const prefix = new Set(reads);
  reads.length = 0;
  expect(await storage.commitSegmentedStockEvent(draft)).toBeDefined();
  const [after, duplicate] = await Promise.all([reader.readWorld(), reader.readWorld()]);
  expect(after).toBe(duplicate);
  expect(after.revision).toBe(before.revision + 1);
  expect(reads).toHaveLength(1);
  expect(prefix.has(reads[0]!)).toBe(false);
  expect(before.projection.events[draft.event.eventId]).toBeUndefined();
  expect(after).toEqual(await createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port }).readWorld());
});

it('keeps an earlier reader isolated while a newer revision finishes first', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'overlapping-worlds';
  const { storage, draft, head } = await compactInventoryFixture(namespaceId, port);
  let unblock!: () => void;
  const waiting = new Promise<void>(resolve => { unblock = resolve; });
  let reached!: () => void;
  const captured = new Promise<void>(resolve => { reached = resolve; });
  /** Suspend only the first read of the old revision after its published head is fixed. */
  let pause = true;
  const reader = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Let a second reader finish at the peer's later head. */
    async read(family, id) {
      if (family === INVENTORY_ONCE_WORLD_DELTA_FAMILY && pause) {
        pause = false;
        reached();
        await waiting;
      }
      return port.read(family, id);
    },
  } });
  await reader.readSegmentedStockHead();
  const earlier = reader.readWorld();
  try {
    await captured;
    expect(await storage.commitSegmentedStockEvent(draft)).toBeDefined();
    const later = await reader.readWorld();
    expect(later.revision).toBe(head.worldRevision + 1);
    unblock();
    const old = await earlier;
    expect(old.revision).toBe(head.worldRevision);
    expect(old.projection.events[draft.event.eventId]).toBeUndefined();
    expect(later.projection.events[draft.event.eventId]).toBeDefined();
    expect(await reader.readWorld()).toBe(later);
  } finally {
    unblock();
  }
});

it('a compact retry reuses the first retained event and repair plan without an unrelated publication', async () => {
  const { port, fail } = shortPagePort();
  const { storage, draft, head } = await compactInventoryFixture('compact-frozen-retry', port);
  fail.compactOnce = true;
  expect(await storage.commitSegmentedStockEvent(draft)).toBeUndefined();
  expect((await storage.readSegmentedStockHead()).worldRevision).toBe(head.worldRevision);
  const retry = await storage.commitSegmentedStockEvent({ ...draft, recordedAtEpochMs: 22 });
  expect(retry).toMatchObject({ worldRevision: head.worldRevision + 1, recordedAtEpochMs: 21,
    event: { recordedAtEpochMs: 21, eventId: draft.event.eventId }, replayed: false });
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(head.recordSequence + 1);
  expect((await storage.readOperation(draft.operationId))?.event?.recordedAtEpochMs).toBe(21);
});

it('rejects an append whose exact identity aborts and releases its fence at the same revision', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'compact-claim-abort-race';
  const { storage, draft, head } = await compactInventoryFixture(namespaceId, port);
  const paused = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after')
        throw new Error('interrupted after taking the fence');
    },
  });
  let peerAborted = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async compareAndSet(family, id, expected, replacement) {
      if (!peerAborted && family === INVENTORY_ONCE_HEAD_CLASS && typeof replacement.worldDeltaHeadId === 'string' &&
          replacement.worldPublished === undefined) {
        peerAborted = true;
        await expect(paused.commitSegmentedStockEvent(draft)).rejects.toThrow('interrupted after taking the fence');
        const aborted = await storage.abort(draft.operationId);
        expect(aborted.state).toBe('aborted');
        expect((await storage.readSegmentedStockHead()).worldRevision).toBe(head.worldRevision);
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  await expect(racer.commitSegmentedStockEvent(draft)).rejects.toThrow('Aborted inventory operation identity cannot be reused');
  expect(peerAborted).toBe(true);
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(head.recordSequence);
  expect((await storage.readOperation(draft.operationId))?.state).toBe('aborted');
  expect(Object.values((await storage.readWorld()).projection.positions)).toHaveLength(0);
});

it('fills and continues a logical catalogue bucket across conforming short physical pages', async () => {
  const { port } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'short-catalogue' });
  const catalog = defineInventoryCatalog({
    itemRevisions: ['a', 'b', 'c'].map(revisionId => defineScalarInventoryItem({ itemId: 'supply', revisionId, unit: 'piece' })),
    activeItemRevisionIds: { supply: 'c' },
  });
  await createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } }).catalog.publish({
    operationId: 'catalogue', occurredAtEpochMs: 1,
  });
  const catalogRoot = (await storage.readSegmentedStockHead()).catalogRoot;
  const idx = { catalogRoot, index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: 'supply', limit: 2 };
  const page = await storage.queryInventoryCatalogRecords(idx);
  expect(page.records.map(row => row.id)).toEqual(['a', 'b']);
  expect(page.nextAfterRevisionId).toBe('b');
  const cursor = page.nextAfterRevisionId;
  if (cursor === undefined) throw new Error('Short physical pages must retain the logical cursor.');
  const last = await storage.queryInventoryCatalogRecords({ ...idx, afterRevisionId: cursor });
  expect(last.records.map(row => row.id)).toEqual(['c']);
  expect(last.nextAfterRevisionId).toBeUndefined();
});

it('publishes the frozen event after a repair reader tries to change its applying operation', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'applying-read-isolation';
  const { storage, draft } = await compactInventoryFixture(namespaceId, port);
  const paused = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw new Error('pause after claim');
    },
  });
  await expect(paused.commitSegmentedStockEvent(draft)).rejects.toThrow('pause after claim');
  const event = (await storage.readOperation(draft.operationId))?.event;
  if (!event) throw new Error('The applying receipt must retain its event.');
  Reflect.set(event, 'occurredAtEpochMs', 999);
  await resumeInventoryDurableOperation(storage, draft.operationId);
  expect((await storage.readOperation(draft.operationId))?.event?.occurredAtEpochMs).toBe(3);
});

it('retains stage flags that a peer wrote immediately before the abort claim', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'abort-observes-stage';
  const { storage, draft } = await compactInventoryFixture(namespaceId, port);
  const paused = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw new Error('pause after claim');
    },
  });
  await expect(paused.commitSegmentedStockEvent(draft)).rejects.toThrow('pause after claim');
  expect((await storage.readOperation(draft.operationId))?.eventWritten).toBe(false);
  let stageWon = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async compareAndSet(family, id, expected, replacement) {
      if (!stageWon && family === INVENTORY_ONCE_HEAD_CLASS && replacement.abortClaimed === true) {
        stageWon = true;
        expect((await storage.writeEvent(draft.operationId)).eventWritten).toBe(true);
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  expect(await racer.abort(draft.operationId)).toMatchObject({ state: 'aborted', eventWritten: true });
  expect(stageWon).toBe(true);
  expect((await storage.readOperation(draft.operationId))?.eventWritten).toBe(true);
});

it('resolves exact applying and terminal count retries before rerunning admission policy', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'count-replay-admission';
  const { storage: original, catalog, draft } = await compactInventoryFixture(namespaceId, port);
  expect(await original.commitSegmentedStockEvent(draft)).toBeDefined();
  let rejectAdmission = false;
  let interrupt = true;
  let admissions = 0;
  const storage = createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: port,
    extension: {
      /** Count admission owns no additional state. */
      factKinds: [],
      /** Reject new admissions after the original plan has been frozen. */
      validateCount() {
        admissions++;
        if (rejectAdmission) throw new Error('current policy rejects a new count');
        return undefined;
      },
    },
    failpoint({ operationId, stage, timing }) {
      if (interrupt && operationId === 'count-start' && stage === InventoryStorageWriteStage.Complete && timing === 'before')
        throw new Error('interrupted count completion');
    },
  });
  let admitted: BeginInventoryDurableOperationInput | undefined;
  const inventory = createInventoryOnce({
    catalog, clock: { nowEpochMs: () => 30 },
    storage: { ...canonicalForwardingStorage(storage), async begin(input) {
      if (input.plan.countDelta) admitted = input;
      return storage.begin(input);
    } },
  });
  await expect(inventory.counts.start({
    operationId: 'count-start', countId: 'count', startedAtEpochMs: 9,
    selector: { itemId: 'item', withinPlacementNodeIds: ['source'] },
  })).rejects.toThrow('interrupted count completion');
  if (!admitted) throw new Error('Expected a real admitted canonical count.');
  expect(admissions).toBe(1);
  rejectAdmission = true;
  expect(await storage.begin(admitted)).toMatchObject({ operation: { state: 'applying' }, created: false });
  interrupt = false;
  await storage.complete('count-start');
  expect(await storage.begin(admitted)).toMatchObject({ operation: { state: 'completed' }, created: false });
  expect(admissions).toBe(1);
});

it('returns terminal history if a peer releases the migration after the exact history lookup', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'migration-history-race';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const migrationId = 'held-migration';
  const plan = defineInventoryMigration({ catalog, declaration: {
    migrationId, sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
  } });
  const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
  const paused = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.MigrationBegin && timing === 'after')
        throw new Error('migration stopped after its initial claim');
    },
  });
  await expect(applyInventoryMigrationPlan({ catalog, storage: paused, plan, dryRun, clock: { nowEpochMs: () => 30 } }))
    .rejects.toThrow('migration stopped after its initial claim');
  expect((await storage.readMigrationManifest(migrationId))?.state).toBe('applying');
  let exactReads = 0;
  let published = false;
  const reader = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async read(family, id) {
      const before = await port.read(family, id);
      // Recovery performs one history lookup, then the manifest read begins its own lookup.
      if (family === INVENTORY_ONCE_HISTORY_CLASS && before === undefined && ++exactReads === 2) {
        await resumeInventoryMigrationManifest(storage, migrationId);
        published = true;
      }
      return before;
    },
  } });
  expect(await reader.readMigrationManifest(migrationId)).toMatchObject({ state: 'completed' });
  expect(published).toBe(true);
  expect(await reader.readMigrationManifest('never-created')).toBeUndefined();
});

it('does not publish a compact event when its receipt aborts before selecting the same-revision head', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'compact-abort-before-head';
  const { storage, draft, head } = await compactInventoryFixture(namespaceId, port);
  const paused = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after')
        throw new Error('interrupted after claiming the compact operation');
    }
  });
  let intervened = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async read(family, id) {
      const before = await port.read(family, id);
      if (!intervened && family === INVENTORY_ONCE_HISTORY_CLASS && !before) {
        intervened = true;
        await expect(paused.commitSegmentedStockEvent(draft)).rejects.toThrow('interrupted after claiming the compact operation');
        expect(await storage.abort(draft.operationId)).toMatchObject({ state: 'aborted' });
      }
      return before;
    },
  } });
  await expect(racer.commitSegmentedStockEvent(draft)).rejects.toThrow('Aborted inventory operation identity cannot be reused');
  expect(intervened).toBe(true);
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(head.recordSequence);
  expect((await storage.readOperation(draft.operationId))?.state).toBe('aborted');
  expect(Object.values((await storage.readWorld()).projection.positions)).toHaveLength(0);
});

it('retries a rejected host-fact read only after publication advances', async () => {
  class ProjectionReader extends AtomicDocumentInventoryOnceDurableStorage {
    /** Exercise the same publication boundary available to a host projection. */
    readProjection(read: (revision: number) => Promise<number>) {
      return this.withPublishedFacts(read, 'projection changed');
    }
  }
  const { port } = shortPagePort();
  const namespaceId = 'host-fact-revision-race';
  const reader = new ProjectionReader({ documents: port, namespaceId });
  const peer = new AtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage: peer, catalog, clock: { nowEpochMs: () => 20 } });
  /** Record both attempted publication revisions. */
  const observed: number[] = [];
  const openingRevision = (await peer.readSegmentedStockHead()).worldRevision;
  const mismatch = new Error('host summary and detail did not agree');
  const selected = await reader.readProjection(async revision => {
    observed.push(revision);
    if (observed.length === 1) {
      await inventory.stock.receive({ operationId: 'intervening-receipt', occurredAtEpochMs: 1,
        to: { itemId: 'supply', placementNodeId: 'store' }, amount: stockAmount('1', 'piece') });
      throw mismatch;
    }
    return revision;
  });
  expect(observed).toEqual([openingRevision, openingRevision + 1]);
  expect(selected).toBe(openingRevision + 1);
  const sameRevisionFailure = vi.fn(async () => { throw mismatch; });
  await expect(reader.readProjection(sameRevisionFailure)).rejects.toBe(mismatch);
  expect(sameRevisionFailure).toHaveBeenCalledTimes(1);
});

it('orders durable repair facts by UTF-16 identity rather than the writer locale', async () => {
  const rows = [
    inventoryOnceStateFact('ä', 'one', 1),
    inventoryOnceStateFact('z', 'ä', 2),
    inventoryOnceStateFact('z', 'z', 3),
  ];
  const roots = emptyInventoryOnceStateRoots();
  expect(inventoryOnceStatePlan([], rows, roots).rows.map(row => [row.recordKind, row.recordKey]))
    .toEqual([['z', 'z'], ['z', 'ä'], ['ä', 'one']]);
  const { port } = shortPagePort();
  const storage = new AtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'unicode-order' });
  const world = await storage.readWorld();
  expect(inventoryOnceStatePlanFromWorlds(undefined, world, roots, () => rows).rows
    .filter(row => row.recordKind === 'z' || row.recordKind === 'ä')
    .map(row => [row.recordKind, row.recordKey])).toEqual([['z', 'z'], ['z', 'ä'], ['ä', 'one']]);
});

it('validates a wide allocation quote without fetching its selected positions twice', async () => {
  const { port } = shortPagePort();
  const { storage, catalog } = await compactInventoryFixture('wide-quote', port);
  const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(30) });
  const lines = Array.from({ length: 260 }, (_, i) => ({
    to: { itemId: 'item', placementNodeId: 'shelf-' + i }, amount: stockAmount('1', 'piece'),
  }));
  await inventory.stock.receiveMany({ operationId: 'delivery', occurredAtEpochMs: 4, lines });
  const batches = vi.spyOn(port, 'readMany');
  const singles = vi.spyOn(port, 'read');
  const result = await inventory.read.planAllocations({
    operationId: 'quote', occurredAtEpochMs: 5,
    requests: [{ requestId: 'pick', selector: { itemId: 'item' },
      amount: stockAmount(String(lines.length), 'piece'), method: InventoryAllocationMethod.Fifo }],
  });
  expect(result.event.stockEffects).toHaveLength(lines.length);
  for (const call of singles.mock.results)
    expect((await call.value)?.recordKind).not.toBe(InventoryOnceStateRecordKind.Position);
  for (const call of batches.mock.results) for (const row of await call.value)
    expect(row?.recordKind).not.toBe(InventoryOnceStateRecordKind.Position);
});

it.each([8, 128])('bounds journal hydration with %i receipts on one balance', async (depth) => {
  const { port } = shortPagePort();
  const namespaceId = 'dense-' + depth;
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const writer = createInventoryOnce({ storage, catalog, clock });
  const selector = { itemId: 'item' };
  const empty = await writer.read.stockOverview(['item'], 30);
  expect(empty.get('item')?.revisionTotals).toEqual((await writer.read.summary(selector)).revisions.map(
    ({ itemRevisionId, total }) => ({ itemRevisionId, measurements: total })
  ));
  for (let index = 0; index < depth; index++) {
    await writer.stock.receive({ operationId: 'receipt-' + index, occurredAtEpochMs: 4,
      to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('1', 'piece') });
  }
  const revision = await writer.read.withRevision(async reports => reports.worldRevision);
  const countId = 'sheet';
  await writer.counts.start({ countId, operationId: 'open', selector, startedAtEpochMs: 5, sourceReference: 'cycle' });
  await writer.counts.observe({ countId, operationId: 'observe', observedAtEpochMs: 6, observations: [] });
  expect(await writer.read.withRevision(async reports => reports.stockChangesSince(revision))).toEqual(new Set());
  const cold = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const reader = createInventoryOnce({ storage: cold, clock });
  expect(await reader.read.withRevision(async reports => reports.stockChangesSince(revision))).toBeUndefined();
  const world = vi.spyOn(cold, 'readWorld').mockRejectedValue(new Error('Report loaded the complete world.'));
  const batches = vi.spyOn(port, 'readMany');
  const postings = vi.spyOn(port, 'readJournalPostings');
  const plan = await reader.counts.planReconciliation({ countId, operationId: 'review', completedAtEpochMs: 25 });
  expect(plan.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(-depth);
  const overview = await reader.read.stockOverview(['item'], 30);
  const work = await reader.read.itemWork('item');
  expect(work.counts.map(count => count.countId)).toEqual([countId]);
  expect((await reader.read.itemWork('item', 'cycle')).counts).toEqual(work.counts);
  expect((await reader.read.itemWork('item', 'audit')).counts).toEqual([]);
  expect(overview.get('item')?.revisionTotals).toEqual((await writer.read.summary(selector)).revisions.map(
    ({ itemRevisionId, total }) => ({ itemRevisionId, measurements: total })
  ));
  expect(overview.get('item')?.positions).toHaveLength(1);
  expect(postings).not.toHaveBeenCalled();
  expect(batches.mock.calls.filter(([family]) => family === 'journal-event')).toHaveLength(0);
  for (const itemIds of [undefined, ['item']]) {
    batches.mockClear();
    const page = await reader.read.events({ ...(itemIds ? { itemIds } : {}), direction: InventoryEventQueryDirection.Descending, limit: 3 });
    expect(page.events).toHaveLength(3);
    expect(page.nextCursor).toBeDefined();
    // The second query selects the very same bodies through an item posting.
    expect(batches.mock.calls.filter(([family]) => family === 'journal-event').map(([, ids]) => ids.length)).toEqual(itemIds ? [] : [4]);
  }
  // A precision-only edit must reach both an open reader and a cold reopen without disabling direct reads.
  const [root] = (await reader.read.events({ itemIds: ['item'], limit: 1 })).events;
  if (!root) throw new Error('The opening receipt was not found.');
  const exportCatalog = vi.spyOn(storage, 'readInventoryCatalogSnapshot');
  await writer.stock.correct({ operationId: 'restated', occurredAtEpochMs: 5, correctsEventId: root.eventId,
    reason: 'Supplier precision', replaceWith: plans => plans.receive({ occurredAtEpochMs: 4,
      to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('1.00', 'piece') }) });
  batches.mockClear();
  expect(exportCatalog).not.toHaveBeenCalled();
  const reopened = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const reopenedWorld = vi.spyOn(reopened, 'readWorld').mockRejectedValue(new Error('Report loaded the complete world.'));
  for (const { counts } of [reader, createInventoryOnce({ storage: reopened, clock })]) {
    const edited = await counts.planReconciliation({ countId, operationId: 'review', completedAtEpochMs: 25 });
    expect(edited.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity('-' + depth + '.00', 'piece'));
  }
  expect(batches.mock.calls.filter(([family]) => family === 'journal-event')).toHaveLength(0);
  expect(world).not.toHaveBeenCalled();
  expect(reopenedWorld).not.toHaveBeenCalled();
});

it('keeps superseded movement dates and exact lot selections scoped after reopen', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'movement-window';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const day = 86_400_000;
  const clock = clockAt(8 * day);
  const writer = createInventoryOnce({ storage, catalog, clock });
  const to = { itemId: 'item', placementNodeId: 'source', lotId: 'source-lot' };
  const amount = stockAmount('1', 'piece');
  const root = await writer.stock.receive({ operationId: 'root', occurredAtEpochMs: day, to, amount });
  const other = await writer.stock.receive({ operationId: 'other', occurredAtEpochMs: 5 * day, to: { ...to, lotId: 'other' }, amount });
  const cold = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const { read } = createInventoryOnce({ storage: cold, clock });
  vi.spyOn(cold, 'readWorld').mockRejectedValue(new Error('Window read requested a snapshot.'));
  const batches = vi.spyOn(port, 'readMany');
  const states = vi.spyOn(port, 'readStateRecords');
  expect(await read.positions({ itemId: 'item', lotIds: ['source-lot'] })).toHaveLength(1);
  expect(states.mock.calls[0]?.[0].lotIdentities).toHaveLength(1);
  expect((await read.events({ occurredFromEpochMs: 2 * day, occurredThroughEpochMs: 3 * day })).events).toEqual([]);
  expect(await read.effectiveStockMovements(2 * day, 3 * day)).toEqual([]);
  expect((await read.events({ itemIds: ['item'], occurredFromEpochMs: 2 * day, occurredThroughEpochMs: 3 * day })).events).toEqual([]);
  expect(batches.mock.calls.filter(([family]) => family === 'journal-event')).toHaveLength(0);
  for (const occurrence of [2, 3]) {
    await writer.stock.correct({ operationId: 'edit-' + occurrence, occurredAtEpochMs: 6 * day,
      correctsEventId: root.event.eventId, reason: 'Correct delivery date',
      replaceWith: plans => plans.receive({ occurredAtEpochMs: occurrence * day, to, amount }) });
    expect(await read.effectiveStockMovements(day, occurrence * day - 1)).toEqual([]);
    expect(await read.effectiveStockMovements(occurrence * day, occurrence * day)).toMatchObject([{ eventId: root.event.eventId }]);
  }
  expect(await read.effectiveStockMovements(2 * day, 2 * day)).toEqual([]);
  // An open-ended window names only days the journal has reached.
  const postings = vi.spyOn(port, 'readJournalPostings');
  expect(await read.effectiveStockMovements(0, Number.MAX_SAFE_INTEGER)).toHaveLength(2);
  for (const [{ resourceKeys }] of postings.mock.calls) expect(resourceKeys.length).toBeLessThan(10);
  expect(await read.eventsById([root.event.eventId, other.event.eventId])).toEqual(
    new Map([root.event, other.event].map(event => [event.eventId, event])));
});

it('reviews a cold direct count without reading its receipt history and retries a raced position read', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'count-cut';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const writer = createInventoryOnce({ storage, catalog, clock });
  const to = { itemId: 'item', placementNodeId: 'source' };
  for (let index = 0; index < 12; index++) {
    await writer.stock.receive({ operationId: 'receipt-' + index, occurredAtEpochMs: 4, to, amount: stockAmount('1', 'piece') });
  }
  const countId = 'sheet';
  const selector = { itemId: 'item', placementNodeIds: ['source'] };
  await writer.counts.start({ countId, operationId: 'open', selector, startedAtEpochMs: 5 });
  await writer.counts.observe({ countId, operationId: 'observe', observedAtEpochMs: 6, observations: [] });
  const cold = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const reader = createInventoryOnce({ storage: cold, clock });
  const command = { countId, operationId: 'close', completedAtEpochMs: 25 };
  const pages = vi.spyOn(port, 'readJournalPostings');
  const world = vi.spyOn(cold, 'readWorld').mockRejectedValue(new Error('Direct count requested the world.'));
  const first = await reader.counts.planReconciliation(command);
  expect(first.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(-12);
  expect(pages).not.toHaveBeenCalled();
  // Force a different writer to append after the reader has already captured the stock cut.
  const read = port.readStateRecords.bind(port);
  vi.spyOn(port, 'readStateRecords').mockImplementationOnce(async query => {
    expect(query.recordKind).toBe('position');
    const captured = await read(query);
    await writer.stock.receive({ operationId: 'physical-later', occurredAtEpochMs: 9, to, amount: stockAmount('8', 'piece') });
    await writer.stock.receive({ operationId: 'recorded-late', occurredAtEpochMs: 6, to, amount: stockAmount('2', 'piece') });
    return captured;
  });
  const preview = await reader.counts.planReconciliation(command);
  expect(preview.basedOnWorldRevision).toBe(first.basedOnWorldRevision + 2);
  expect(preview.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(-14);
  const result = await reader.counts.reconcile(command);
  expect(result.event?.stockEffects).toEqual(preview.event?.stockEffects);
  expect((await reader.read.positions(selector))[0]?.measurements.primary.quantity.amountMinor).toBe(8);
  expect(world).not.toHaveBeenCalled();
});

it('keeps the highest physical time across writers, reopens and out-of-order receipts', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'count-backdated';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const first = createInventoryOnce({ storage, catalog, clock });
  const to = { itemId: 'item', placementNodeId: 'source' };
  await first.stock.receive({ operationId: 'physically-later', occurredAtEpochMs: 20, to, amount: stockAmount('8', 'piece') });
  const second = createInventoryOnce({ storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId }), clock });
  await second.stock.receive({ operationId: 'earlier', occurredAtEpochMs: 3, to, amount: stockAmount('2', 'piece') });
  const countId = 'sheet';
  await first.counts.start({ countId, operationId: 'open', selector: { itemId: 'item' }, startedAtEpochMs: 5 });
  await first.counts.observe({ countId, operationId: 'observe', observedAtEpochMs: 6, observations: [] });
  const review = createInventoryOnce({ storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId }), clock });
  const command = { countId, operationId: 'close', completedAtEpochMs: 25 };
  const preview = await review.counts.planReconciliation(command);
  expect(preview.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(-2);
  expect((await review.counts.reconcile(command)).event?.stockEffects).toEqual(preview.event?.stockEffects);
  expect((await review.read.positions({ itemId: 'item' }))[0]?.measurements.primary.quantity.amountMinor).toBe(8);
});

it('publishes fenced stock history with FIFO overrides, open counts and cold replay parity', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'indexed-history';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const inventory = createInventoryOnce({ storage, catalog, clock });
  const to = { itemId: 'item', placementNodeId: 'source' };
  const received = await inventory.stock.receive({ operationId: 'original', occurredAtEpochMs: 5,
    to, amount: stockAmount('3', 'piece') });
  const selector = { itemId: 'item', placementNodeIds: ['source'] };
  const countId = 'open-sheet';
  await inventory.counts.start({ countId, operationId: 'start', selector, startedAtEpochMs: 10 });
  const [position] = await inventory.read.positions(selector);
  if (!position) throw new Error('Missing starting inventory.');
  await inventory.counts.observe({ countId, operationId: 'observe', observedAtEpochMs: 12,
    observations: [{ position: position.key, measurements: position.measurements }] });
  const prior = await storage.readWorld();
  const world = vi.spyOn(storage, 'readWorld').mockRejectedValue(new Error('Unexpected full history.'));
  const begin = vi.spyOn(storage, 'begin').mockRejectedValue(new Error('Unexpected canonical publication.'));
  const correction: Parameters<typeof inventory.stock.correct>[0] = {
    operationId: 'age-only', correctsEventId: received.event.eventId, occurredAtEpochMs: 15, reason: 'Earlier receipt',
    replaceWith: plans => plans.receive({ occurredAtEpochMs: 4, to, amount: stockAmount('3', 'piece') }),
  };
  const repair: Parameters<typeof inventory.stock.recordHistorical>[0] = {
    operationId: 'backfill', occurredAtEpochMs: 16, reason: 'Earlier receipt discovered',
    assertions: [{ assertionId: 'late-entry', assert: plans => plans.receive({
      occurredAtEpochMs: 7, to, amount: stockAmount('2', 'piece'),
    }) }],
  };
  try {
    const age = await inventory.stock.correct(correction);
    expect(age.event.stockEffects).toHaveLength(0);
    expect(age.event.positiveLayerProvenanceOverrides?.[0]?.startedAtEpochMs).toBe(4);
    const updated = await inventory.stock.correct({ ...correction, operationId: 'change-quantity',
      replaceWith: plans => plans.receive({ occurredAtEpochMs: 4, to, amount: stockAmount('4', 'piece') }) });
    expect(updated.event.correction?.supersedesCorrectionEventId).toBe(age.event.eventId);
    const late = await inventory.stock.recordHistorical(repair);
    expect(late.event.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(2);
    expect((await inventory.stock.recordHistorical(repair)).replayed).toBe(true);
    expect((await inventory.stock.correct(correction)).replayed).toBe(true);
    await expect(inventory.stock.correct({ ...correction, reason: 'changed' })).rejects.toThrow(/intent/);
    expect((await inventory.read.positions(selector))[0]?.measurements.primary.quantity.amountMinor).toBe(6);
    expect(world).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
    begin.mockRestore();
  }
  const cold = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port });
  const rebuilt = await cold.readWorld();
  expect(rebuilt).toEqual(await storage.readWorld());
  expect(rebuilt.revision).toBe(prior.revision + 3);
  expect(rebuilt.projection.positiveLayerStartedAtEpochMsByPositionId[inventoryStockPositionIdentity(position.key)]).toBe(4);
  const reopened = createInventoryOnce({ storage: cold, clock });
  const command = { countId, operationId: 'reconcile', completedAtEpochMs: 20 };
  const preview = await reopened.counts.planReconciliation(command);
  expect(preview.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(-3);
  expect((await reopened.counts.reconcile(command)).event?.stockEffects).toEqual(preview.event?.stockEffects);
});

it('edits quantity and lot metadata independently without reading the world', async () => {
  const { port } = shortPagePort();
  const { storage, catalog } = await compactInventoryFixture('history-lot-master', port);
  const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(30) });
  const to = { itemId: 'item', placementNodeId: 'source', lotId: 'lot' };
  const before = await inventory.read.withRevision(async reports => reports.worldRevision);
  const received = await inventory.stock.receive({ operationId: 'receive-with-lot', occurredAtEpochMs: 4,
    to, amount: stockAmount('2', 'piece'), lot: { expiresAtEpochMs: 500 } });
  expect(await inventory.read.withRevision(async reports => reports.stockChangesSince(before))).toEqual(new Set(['item']));
  expect(await inventory.read.datedPositions(['item'], 500)).toEqual((await inventory.read.snapshot()).datedPositions(['item'], 500));
  expect(await inventory.read.datedPositions(['item'], 499)).toMatchObject([{ effectiveUseByEpochMs: 500, expired: false }]);
  await inventory.placement.define({ operationId: 'outer', occurredAtEpochMs: 5, nodeId: 'outer',
    placementNode: { acceptsPlacement: true, useByEpochMs: 400 } });
  await inventory.placement.move({ operationId: 'inside', occurredAtEpochMs: 6, nodeId: 'source', into: 'outer' });
  // The same balance now qualifies twice. Its ancestor wins until the container moves out.
  expect(await inventory.read.datedPositions(['item'], 450)).toMatchObject([{ effectiveUseByEpochMs: 400, expired: true }]);
  await inventory.placement.move({ operationId: 'outside', occurredAtEpochMs: 6, nodeId: 'source', into: 'yard' });
  expect(await withInventoryReadSnapshot(storage, async snapshot => snapshot.readStockOverviewRows?.(new Set(['item']), true)))
    .toMatchObject([{ ancestry: ['source', 'yard'], effectiveUseByEpochMs: 500 }]);
  expect(await inventory.read.datedPositions(['item'], 450)).toMatchObject([{ effectiveUseByEpochMs: 500, expired: false }]);
  const begin = vi.spyOn(storage, 'begin');
  const world = vi.spyOn(storage, 'readWorld').mockRejectedValue(new Error('Correction read the world.'));
  await inventory.stock.correct({ operationId: 'adjust-receipt', correctsEventId: received.event.eventId,
    occurredAtEpochMs: 7, reason: 'Recounted',
    replaceWith: plans => plans.receive({ occurredAtEpochMs: 4, to, amount: stockAmount('3', 'piece'), lot: { expiresAtEpochMs: 500 } }) });
  const edit = await inventory.lots.correct({ operationId: 'change-expiry', occurredAtEpochMs: 8, itemId: 'item',
    lotId: 'lot', reason: 'Check label', lot: { expiresAtEpochMs: 600 } });
  expect(edit.event.stockEffects).toEqual([]);
  expect(edit.event.correctionReplacement?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(3);
  expect(await inventory.read.datedPositions(['item'], 500)).toMatchObject([{ effectiveUseByEpochMs: 600 }]);
  await inventory.stock.correct({ operationId: 'remove-definition', correctsEventId: received.event.eventId,
    occurredAtEpochMs: 7, reason: 'Lot evidence retracted',
    replaceWith: plans => plans.receive({ occurredAtEpochMs: 4, to, amount: stockAmount('2', 'piece') }) });
  expect(await inventory.read.datedPositions(['item'], 500)).toEqual([]);
  expect(begin).not.toHaveBeenCalled();
  expect(world).not.toHaveBeenCalled();
  world.mockRestore();
  const cold = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'history-lot-master', documents: port });
  expect(await cold.readWorld()).toEqual(await storage.readWorld());
  expect(Object.values((await cold.readWorld()).projection.lots)).toHaveLength(0);
});

it('keeps a host balance correct through native receipt and canonical stock correction', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'native-and-canonical-balance';
  const postingReads = vi.spyOn(port, 'readJournalPostings');
  const exactReads = vi.spyOn(port, 'read');
  const storage = new AtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId, extension: {
    /** Both publication paths update one balance fact. */
    factKinds: ['test-summary'],
    /** Rebuild the balance from the corrected position. */
    projectWorld(world) {
      const position = Object.values(world.projection.positions)[0];
      return [inventoryOnceStateFact('test-summary', 'balance', position?.measurements.primary.quantity.amountMinor ?? 0)];
    },
    /** The only native stock event in this fixture receives one piece. */
    async projectEvent() { return [inventoryOnceStateFact('test-summary', 'balance', 1)]; },
  } });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  const to = { itemId: 'supply', placementNodeId: 'store' };
  const received = await inventory.stock.receive({ operationId: 'first', occurredAtEpochMs: 1, to, amount: stockAmount('1', 'piece') });
  const facts = new InventoryOnceIndexedState(port, namespaceId);
  expect(await facts.value('test-summary', 'balance')).toBe(1);
  await inventory.stock.correct({ operationId: 'corrected', occurredAtEpochMs: 3, reason: 'Correct receipt quantity',
    correctsEventId: received.event.eventId, replaceWith: plans => plans.receive({ occurredAtEpochMs: 1, to, amount: stockAmount('2', 'piece') }) });
  expect((await inventory.read.positions({ itemId: 'supply' }))[0]?.measurements.primary.quantity.amountMinor).toBe(2);
  expect(await facts.value('test-summary', 'balance')).toBe(2);
  // The native preview and canonical reducer need the same published position range.
  expect(postingReads.mock.calls.filter(([query]) => query.resourceKeys[0]?.startsWith('position:'))).toHaveLength(1);
  // No immutable plan manifest should be read again at every progress checkpoint.
  let planReads = 0;
  for (const [index, [family]] of exactReads.mock.calls.entries()) {
    if (family === 'blob' && (await exactReads.mock.results[index]?.value)?.kind === 'operation-plan-v1') planReads++;
  }
  expect(planReads).toBeLessThanOrEqual(2);
});

it('finds host facts by an open interval or an empty position', async () => {
  const { port } = shortPagePort();
  const state = new InventoryOnceIndexedState(port, 'host-lookups');
  await state.apply({ roots: emptyInventoryOnceStateRoots(), rows: [
    inventoryOnceStateFact('test-claim', 'broad', 1),
    inventoryOnceStateFact('test-claim', 'ended', 2, { positionId: 'shelf', activeThrough: 50 }),
    inventoryOnceStateFact('test-claim', 'later', 3, { positionId: 'shelf', activeFrom: 51 }),
    inventoryOnceStateFact('test-claim', 'opening', 4, { positionId: 'shelf', activeThrough: 100 }),
  ] }, 1);
  /** Name the claims one indexed lookup returns. */
  const selected = async (query: { readonly activeAt?: number; readonly positionIds?: readonly string[] }) =>
    (await state.facts({ recordKind: 'test-claim', ...query })).map(row => row.recordKey);
  expect(await selected({ activeAt: 50 })).toEqual(['broad', 'opening']);
  expect(await selected({ positionIds: [''] })).toEqual(['broad']);
  expect(await selected({ positionIds: ['shelf'] })).toEqual(['ended', 'later', 'opening']);
});

it('keeps world-only projection facts in step with ordinary receipts', async () => {
  class SummarizedStorage extends AtomicDocumentInventoryOnceDurableStorage {
    /** Read the sample host summary at a coherent publication revision. */
    summary() {
      return this.withPublishedFacts((_, reader) => reader.value('test-summary', 'total'), 'summary changed');
    }
  }
  const { port } = shortPagePort();
  const covered = new SummarizedStorage({ documents: port, namespaceId: 'world-only-summary',
    extension: {
      /** This summary has only a world projector. */
      factKinds: ['test-summary'],
      /** Count positions in the accepted projection. */
      projectWorld(world) {
        return [inventoryOnceStateFact('test-summary', 'total', {
          stockedPositions: Object.keys(world.projection.positions).length,
        })];
      },
    },
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage: covered, catalog, clock: { nowEpochMs: () => 20 } });
  expect(await covered.summary()).toEqual({ stockedPositions: 0 });
  await inventory.stock.receive({ operationId: 'world-only-stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'store' }, amount: stockAmount('1', 'piece') });
  expect(Object.values((await covered.readWorld()).projection.positions)).toHaveLength(1);
  expect(await covered.summary()).toEqual({ stockedPositions: 1 });
});

it('refreshes world projections after eventless counts and reservations', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'eventless-world-projector';
  const storage = new AtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId, extension: {
    /** Track the two books that can change without a stock event. */
    factKinds: ['test-summary'],
    /** The opening receipt leaves both books unchanged. */
    async projectEvent() { return []; },
    /** Include eventless count and reservation changes. */
    projectWorld(world) {
      return [inventoryOnceStateFact('test-summary', 'total', {
        counts: Object.keys(world.counts.counts).length,
        reservations: Object.keys(world.reservations.reservations).length,
      })];
    },
  } });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.stock.receive({ operationId: 'receive-summary-stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'store' }, amount: stockAmount('2', 'piece') });
  const facts = new InventoryOnceIndexedState(port, namespaceId);
  expect(await facts.value('test-summary', 'total')).toEqual({ counts: 0, reservations: 0 });
  await inventory.counts.start({ operationId: 'count-summary', countId: 'count-summary',
    startedAtEpochMs: 4, selector: { itemId: 'supply', withinPlacementNodeIds: ['store'] } });
  expect(await facts.value('test-summary', 'total')).toEqual({ counts: 1, reservations: 0 });
  await inventory.reservations.reserve({ operationId: 'reservation-summary', reservationId: 'reservation-summary',
    itemRevisionId: 'v1', selector: { itemId: 'supply' }, requested: parseQuantity('1', 'piece'), createdAtEpochMs: 5 });
  expect(await facts.value('test-summary', 'total')).toEqual({ counts: 1, reservations: 1 });
});

it('lets a history-aware projector borrow the edited root and the exact boundary without rebuilding', async () => {
  const { port } = shortPagePort();
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  let projected = false;
  const storage = createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId: 'edit-evidence', documents: port, extension: {
      /** The current summary is unaffected by an edit. */
      factKinds: ['summary'],
      /** Accept edits under the planner's publication fence. */
      projectsHistory: true,
      projectWorld(world) {
        if (world.projection.lastRecordSequence > 2) throw new Error('Unexpected complete reconstruction');
        return [];
      },
      async projectEvent(event, _roots, _facts, _count, history) {
        if (event.correction) {
          expect(history?.events.map(row => row.eventId)).toEqual([event.correction.correctsEventId]);
          expect(history?.afterRecordSequence).toBe(1);
          projected = true;
        }
        return [];
      },
    },
  });
  const { stock } = createInventoryOnce({ storage, catalog });
  const to = { itemId: 'supply', placementNodeId: 'store' };
  await stock.receive({ operationId: 'first', occurredAtEpochMs: 1, to, amount: stockAmount('2', 'piece') });
  const { event } = await stock.receive({ operationId: 'second', occurredAtEpochMs: 2, to, amount: stockAmount('2', 'piece') });
  await stock.correct({ operationId: 'edit', occurredAtEpochMs: 3, correctsEventId: event.eventId, reason: 'Wrong count',
    replaceWith: plans => plans.receive({ occurredAtEpochMs: 2, to, amount: stockAmount('1', 'piece') }) });
  expect(projected).toBe(true);
});

it('reports failed asynchronous initialization through the first storage operation', async () => {
  const { port } = shortPagePort();
  const original = new Error('database schema is unavailable');
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'schema-error', documents: {
    ...port,
    async ensureClass() { throw original; },
  } });
  // Construction before the consumer is scheduled is supported.
  await new Promise<void>(resolve => setImmediate(resolve));
  await expect(storage.readWorld()).rejects.toBe(original);
});

it.each([false, true])('keeps the predecessor after a partial indexed state write (canonical %s)', async (canonical) => {
  const { port, rows } = shortPagePort();
  const observed: (string | undefined)[] = [];
  let positionKey: string | undefined;
  let failAfterPosition = false;
  const documents: InventoryOnceAtomicDocumentPort = {
    ...port,
    async compareAndSet(family, id, expected, replacement) {
      const written = await port.compareAndSet(family, id, expected, replacement);
      if (written && failAfterPosition && rows.get(JSON.stringify([family, id]))?.recordKind === 'position') {
        failAfterPosition = false;
        throw new Error('state writer interrupted after applying the position');
      }
      return written;
    },
  };
  const storage = new AtomicDocumentInventoryOnceDurableStorage({
    documents,
    namespaceId: 'partial-predecessor-' + canonical,
    extension: {
      /** Capture evidence without publishing host facts. */
      factKinds: [],
      /** Freeze predecessors only for the position rows being inspected. */
      beforeStatePageKinds: ['position'],
      /** Observe the same position before-image after an interrupted write. */
      async beforeStatePage(_revision, _page, rows, previous) {
        const positions = rows.filter(r => r.recordKind === 'position');
        const [first] = positions;
        if (!first) return;
        positionKey = first.recordKey;
        const prior = await previous.factsByKeys('position', positions.map(r => r.recordKey));
        observed.push(prior[0]?.payloadJson);
      },
    },
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage: canonical ? canonicalForwardingStorage(storage) : storage,
    catalog, clock: { nowEpochMs: () => 20 } });
  const receipt = { occurredAtEpochMs: 1, to: { itemId: 'supply', placementNodeId: 'store' },
    amount: stockAmount('1', 'piece') };
  await inventory.stock.receive({ ...receipt, operationId: 'predecessor-opening' });
  expect(observed).toEqual([undefined]);
  const state = new InventoryOnceIndexedState(documents, 'partial-predecessor-' + canonical);
  if (positionKey === undefined) throw new Error('The original receipt did not project a position.');
  const original = (await state.fact('position', positionKey))?.payloadJson;
  expect(original).toBeDefined();
  failAfterPosition = true;
  await expect(inventory.stock.receive({ ...receipt, operationId: 'predecessor-second' }))
    .rejects.toThrow('state writer interrupted');
  expect(observed).toHaveLength(2);
  expect(observed[1]).toBeDefined();
  await storage.readSegmentedStockHead();
  expect(observed).toHaveLength(3);
  expect(observed).toEqual([undefined, original, original]);
});

it('keeps the namespace writable when a peer aborts the same migration during begin', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'migration-abort-before-claim';
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const migrationId = 'aborted-before-competing-claim';
  const plan = defineInventoryMigration({ catalog, declaration: {
    migrationId, sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
  } });
  const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
  /** Capture the exact typed argument made by the public migration planner. */
  type Begin = Parameters<typeof storage.beginMigrationManifest>[0];
  /** The fixture aborts the first actual planning call before publishing. */
  const exact: Begin[] = [];
  class Capture extends AtomicDocumentInventoryOnceDurableStorage {
    /** Intercept one real migration plan instead of constructing a protocol fixture. */
    override async beginMigrationManifest(input: Begin): ReturnType<typeof storage.beginMigrationManifest> {
      exact.push(input);
      throw new Error('capture the normal begin input');
    }
  }
  await expect(applyInventoryMigrationPlan({ catalog, storage: new Capture({ namespaceId, documents: port }),
    plan, dryRun, clock: { nowEpochMs: () => 30 } })).rejects.toThrow('capture the normal begin input');
  const [input] = exact;
  if (!input) throw new Error('The fixture did not capture the migration plan.');
  let raced = false;
  const waiter = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async read(family, id) {
      const before = await port.read(family, id);
      if (family === INVENTORY_ONCE_HISTORY_CLASS && before === undefined && !raced) {
        raced = true;
        expect((await storage.beginMigrationManifest(input)).created).toBe(true);
        expect(await storage.abortMigrationManifest(migrationId)).toMatchObject({ state: 'aborted' });
      }
      return before;
    },
  } });
  await expect(waiter.beginMigrationManifest(input)).rejects.toThrow(/aborted/i);
  expect(raced).toBe(true);
  await expect(storage.listApplyingMigrationManifests({ limit: 1 })).resolves.toEqual([]);
  const fresh = defineInventoryMigration({ catalog, declaration: {
    migrationId: 'after-abort-next', sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
  } });
  await expect(applyInventoryMigrationPlan({ catalog, storage, plan: fresh,
    dryRun: dryRunInventoryMigration({ catalog, plan: fresh, targetWorld: await storage.readWorld() }),
    clock: { nowEpochMs: () => 30 } })).resolves.toBeDefined();
});

it('does not reacquire a staged count after seeing its retained abort', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'abort-segmented-count-before-claim';
  const { storage, catalog, draft } = await compactInventoryFixture(namespaceId, port);
  expect(await storage.commitSegmentedStockEvent(draft)).toBeDefined();
  /** Capture the exact typed count command produced by the public planner. */
  type CountInput = Parameters<typeof storage.commitSegmentedCountOperation>[0];
  /** Hold the real planning call without inventing a low-level operation. */
  const exact: CountInput[] = [];
  class Capture extends AtomicDocumentInventoryOnceDurableStorage {
    /** Intercept the current native count command before it acquires a fence. */
    override async commitSegmentedCountOperation(input: CountInput): ReturnType<typeof storage.commitSegmentedCountOperation> {
      exact.push(input);
      throw new Error('capture the normal segmented count');
    }
  }
  const operationId = 'aborted-staged-count';
  const inventory = createInventoryOnce({ storage: new Capture({ namespaceId, documents: port }),
    catalog, clock: { nowEpochMs: () => 30 } });
  await expect(inventory.counts.start({ operationId, countId: 'staged', startedAtEpochMs: 9,
    selector: { itemId: 'item', withinPlacementNodeIds: ['source'] } })).rejects.toThrow('capture the normal segmented count');
  const [capturedCount] = exact;
  if (!capturedCount) throw new Error('The fixture did not capture the staged count.');
  /** The later Waiter method owns the exact retained, typed count command. */
  const input = capturedCount;
  const peer = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw new Error('stop after claim');
    },
  });
  let raced = false;
  const waiter = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** A peer's abort advances the fence epoch between our absent receipt and claim. */
    async read(family, id) {
      const row = await port.read(family, id);
      if (!raced && family === INVENTORY_ONCE_HISTORY_CLASS && !row) {
        raced = true;
        await expect(peer.commitSegmentedCountOperation(input)).rejects.toThrow('stop after claim');
        expect(await storage.abort(operationId)).toMatchObject({ state: 'aborted' });
      }
      return row;
    },
  } });
  await expect(waiter.commitSegmentedCountOperation(input)).rejects.toThrow('Aborted inventory operation identity cannot be reused');
  expect(raced).toBe(true);
  expect(await storage.listApplyingOperations({ limit: 1 })).toEqual([]);
  expect((await storage.readWorld()).counts.counts).toEqual({});
});

it('expires the leased reader before verifying a rejected callback’s publication', async () => {
  const { port } = shortPagePort();
  let duringClosingHead: (() => void) | undefined;
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'rejected-read-lease',
    documents: { ...port, async read(family, id) {
      if (family === INVENTORY_ONCE_HEAD_CLASS && duringClosingHead) {
        const inspect = duringClosingHead;
        duringClosingHead = undefined;
        inspect();
      }
      return port.read(family, id);
    } },
  });
  const expected = new Error('original planning rejection');
  let expired: boolean | undefined;
  await expect(withInventoryReadSnapshot(storage, async snapshot => {
    const position = await snapshot.readPositionSegment();
    duringClosingHead = () => {
      try {
        position.contentRoot();
        expired = false;
      } catch (error) {
        expired = error instanceof Error && error.message.includes('snapshot has expired');
      }
    };
    throw expected;
  })).rejects.toBe(expected);
  expect(expired).toBe(true);
});

it.each(['document', 'canonical'] as const)('keeps a rejected report error when the %s closing read fails', async route => {
  const { port } = shortPagePort();
  let failHead = false;
  let closingFailures = 0;
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'rejected-report', documents: {
    ...port,
    async read(family, id) {
      if (failHead && family === INVENTORY_ONCE_HEAD_CLASS) {
        closingFailures++;
        throw new Error('closing read failed');
      }
      return port.read(family, id);
    },
  } });
  const inventory = createInventoryOnce({ clock: clockAt(time0),
    storage: route === 'document' ? storage : canonicalForwardingStorage(storage) });
  const expected = new Error('report rejected');
  await expect(inventory.read.withRevision(async () => {
    failHead = true;
    throw expected;
  })).rejects.toBe(expected);
  expect(closingFailures).toBe(1);
});

it('keeps a staged stock plan eligible when an unrelated abort changes only the fence epoch', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'staged-unrelated-abort';
  const { storage, draft, head, catalog } = await compactInventoryFixture(namespaceId, port);
  const peerId = 'unrelated-abort';
  const peerEvent = createInventoryReceiptEvent({
    catalog, operationId: peerId, occurredAtEpochMs: 4,
    to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('3', 'piece'),
  });
  const peer = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after')
        throw new Error('peer stopped after begin');
    },
  });
  let interrupted = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, failpoint() {}, documents: {
    ...port,
    async compareAndSet(family, id, expected, replacement) {
      if (!interrupted && family === INVENTORY_ONCE_HEAD_CLASS &&
          replacement.fenceId === draft.operationId) {
        interrupted = true;
        await expect(peer.commitSegmentedStockEvent({ ...draft, operationId: peerId,
          intentFingerprint: 'peer intent', event: peerEvent })).rejects.toThrow('peer stopped after begin');
        await storage.abort(peerId);
        expect((await storage.readSegmentedStockHead()).worldRevision).toBe(head.worldRevision);
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  expect(await racer.commitSegmentedStockEvent(draft)).toMatchObject({
    event: { eventId: draft.event.eventId }, worldRevision: head.worldRevision + 1,
  });
  expect(interrupted).toBe(true);
  expect((await storage.readOperation(peerId))?.state).toBe('aborted');
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(head.recordSequence + 1);
  const positions = Object.values((await storage.readWorld()).projection.positions);
  expect(positions).toHaveLength(1);
  expect(positions[0]?.measurements.primary.quantity.amountMinor).toBe(1);
});

it('keeps a staged transfer eligible when an unrelated canonical claim materializes the same revision', async () => {
  const { rows, port } = shortPagePort();
  const namespaceId = 'staged-transfer-materialized-base';
  const { storage, draft, catalog } = await compactInventoryFixture(namespaceId, port);
  const opening = await storage.commitSegmentedStockEvent(draft);
  expect(opening).toBeDefined();
  const base = await storage.readSegmentedStockHead();
  const transferId = 'transfer';
  const operationId = 'staged-transfer';
  const peerId = 'unrelated-canonical-receipt';
  const pause = new Error('pause canonical claim before writing');
  const peer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port,
    failpoint({ stage, timing, operationId: id }) {
      if (id === peerId && stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
    },
  });
  const peerInventory = createInventoryOnce({ storage: canonicalForwardingStorage(peer), catalog,
    clock: { nowEpochMs: () => 24 },
  });
  const position = { itemId: 'item', placementNodeId: 'source' };
  let intervened = false;
  const racer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, failpoint() {}, documents: {
    ...port,
    async compareAndSet(family, id, expected, replacement) {
      if (!intervened && family === INVENTORY_ONCE_HEAD_CLASS && replacement.fenceId === operationId) {
        intervened = true;
        const key = JSON.stringify([family, id]);
        expect(rows.get(key)?.worldRoot).toBe('');
        await expect(peerInventory.stock.receive({ operationId: peerId, occurredAtEpochMs: 4,
          to: position, amount: stockAmount('3', 'piece') })).rejects.toBe(pause);
        await storage.abort(peerId);
        expect(rows.get(key)?.worldRoot).not.toBe('');
        expect(await storage.readSegmentedStockHead()).toEqual(base);
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  // The native transfer should finish this same invocation without a whole-world retry.
  const fullWorldRead = vi.spyOn(racer, 'readWorld').mockRejectedValue(Error('unexpected canonical transfer publication'));
  const inventory = createInventoryOnce({ storage: racer, catalog, clock: { nowEpochMs: () => 25 } });
  const input = { operationId, transferId, occurredAtEpochMs: 5, transitPlacementNodeId: 'transit',
    destinationPlacementNodeId: 'destination', lines: [{ lineId: 'one', from: position, amount: stockAmount('1', 'piece') }] };
  const prepared = await inventory.transfers.prepare(input);
  expect(intervened).toBe(true);
  expect(prepared.transfer.status).toBe('prepared');
  expect(prepared.receipt).toMatchObject({ operationId, worldRevision: base.worldRevision + 1, recordedAtEpochMs: 25 });
  expect(await storage.readOperation(peerId)).toMatchObject({ state: 'aborted' });
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(base.recordSequence + 1);
  expect(await inventory.transfers.prepare(input)).toMatchObject({ receipt: prepared.receipt, replayed: true });
  expect(fullWorldRead).not.toHaveBeenCalled();
  const world = await storage.readWorld();
  expect(world.projection.transfers[transferId]).toMatchObject({ status: 'prepared' });
  const positions = Object.values(world.projection.positions);
  expect(positions).toHaveLength(1);
  expect(positions[0]).toMatchObject({ key: { placementNodeId: 'source' },
    measurements: { primary: { quantity: { amountMinor: 1 } } } });
});

it.each(['world', 'decline', 'accept', 'race', 'race-error', 'stable-error', 'refuse'] as const)('publishes transfers with a %s projection decision', async mode => {
  const { port } = shortPagePort();
  /** Publish a valid peer event only when the chosen projection scenario calls for it. */
  let advanceHead: (() => Promise<void>) | undefined;
  let transferProjections = 0;
  const projectionFailure = new Error('host projector could not combine captured evidence');
  const extension: import('../src/document-storage-api.js').InventoryOnceDocumentExtension = {
    /** Both projectors report the status of the same transfer. */
    factKinds: ['transfer-summary'],
    /** Derive status from the accepted world when native planning declines. */
    projectWorld(world) {
      return [inventoryOnceStateFact('transfer-summary', 'selected', world.projection.transfers.t?.status ?? 'none')];
    },
    ...(mode === 'world' ? {} : {
      /** Exercise the selected transfer decision at the captured revision. */
      async projectEvent(event: import('../src/index.js').InventoryCommittedEvent) {
        if (!event.transferLifecycle) return [];
        transferProjections++;
        if (mode === 'stable-error') throw projectionFailure;
        if ((mode === 'race' || mode === 'race-error') && transferProjections === 1) {
          if (!advanceHead) throw new Error('The publication race fixture is not ready.');
          await advanceHead();
          if (mode === 'race-error') throw projectionFailure;
          return undefined;
        }
        return mode === 'decline' ? undefined : [inventoryOnceStateFact('transfer-summary', 'selected', 'prepared')];
      },
    }),
  };
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: mode, extension });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  const from = { itemId: 'supply', placementNodeId: 'store' };
  await inventory.stock.receive({ operationId: 'opening', occurredAtEpochMs: 1, to: from, amount: stockAmount('2', 'piece') });
  advanceHead = async () => {
    await inventory.stock.receive({ operationId: 'peer', occurredAtEpochMs: 1, to: from, amount: stockAmount('1', 'piece') });
  };
  if (mode === 'accept' || mode === 'race' || mode === 'race-error' || mode === 'refuse')
    vi.spyOn(storage, 'readWorld').mockRejectedValue(Error('unexpected whole-world publication'));
  if (mode === 'refuse') vi.spyOn(storage, 'commitSegmentedStockEvent').mockResolvedValue(undefined);
  const input = { operationId: 'prepare', transferId: 't', occurredAtEpochMs: 2, transitPlacementNodeId: 'in-transit',
    destinationPlacementNodeId: 'other', lines: [{ lineId: 'one', from, amount: stockAmount('1', 'piece') }] };
  if (mode === 'refuse') {
    const before = await storage.readSegmentedStockHead();
    await expect(inventory.transfers.prepare(input)).rejects.toThrow('declined its current publication head');
    expect(await storage.readSegmentedStockHead()).toEqual(before);
    return;
  }
  if (mode === 'stable-error') {
    const before = await storage.readSegmentedStockHead();
    await expect(inventory.transfers.prepare(input)).rejects.toBe(projectionFailure);
    expect(await storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(input.operationId)).toBeUndefined();
    expect(transferProjections).toBe(1);
    return;
  }
  const result = await inventory.transfers.prepare(input);
  if (mode === 'race' || mode === 'race-error') expect(transferProjections).toBe(2);
  expect(result.transfer.status).toBe('prepared');
  const facts = new InventoryOnceIndexedState(port, mode);
  expect(await facts.value('transfer-summary', 'selected')).toBe('prepared');
  const head = await storage.readSegmentedStockHead();
  expect((await inventory.transfers.prepare(input)).receipt).toEqual(result.receipt);
  expect(await storage.readSegmentedStockHead()).toEqual(head);
});

it('budgets wide frozen predecessors with ordered updates and tombstones across repair pages', async () => {
  const { port, rows: documents } = shortPagePort();
  const namespaceId = 'delete-wide-facts';
  const kind = 'wide-host';
  const keys = ['a', 'b', 'c', 'd'];
  const text = 'ก'.repeat(180000);
  const observed: string[] = [];
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId, extension: {
    /** Use one host kind whose values are large enough to require several pages. */
    factKinds: [kind],
    /** Replace the initial four rows with one update and three deletions. */
    projectWorld(world) {
      return world.revision === 0 ? keys.map(key => inventoryOnceStateFact(kind, key, text + key)) :
        [inventoryOnceStateFact(kind, 'b', text + 'updated')];
    },
    /** Budget the original wide values along with each repair page. */
    beforeStatePageKinds: [kind],
    /** Check the prior value for both updates and tombstones. */
    async beforeStatePage(revision, _page, rows, previous) {
      if (revision === 0) return;
      for (const row of rows) {
        if (row.recordKind !== kind) continue;
        expect(await previous.value(kind, row.recordKey)).toBe(text + row.recordKey);
        observed.push(row.recordKey);
      }
    },
  } });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.stock.receive({ operationId: 'remove', occurredAtEpochMs: 1, to: { itemId: 'supply', placementNodeId: 'store' },
    amount: stockAmount('1', 'piece') });
  expect(observed).toEqual(keys);
  expect(await new InventoryOnceIndexedState(port, namespaceId).value(kind, 'b')).toBe(text + 'updated');
  const pages = [...documents.values()].filter(row => row.kind === 'published-state-plan-page-v1');
  expect(pages.length).toBeGreaterThan(1);
  for (const page of pages) expect(Number(page.byteLength)).toBeLessThanOrEqual(1024 * 1024);
});

it.each(['native', 'world-only', 'event-declines'] as const)(
  'publishes current host facts with an unchanged catalogue extension receipt (%s)',
  async (mode) => {
  const { port } = shortPagePort();
  const namespaceId = 'eventless-catalogue-facts';
  const kind = 'world-revision';
  const item = defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { supply: 'v1' } });
  const eventRevisions: number[] = [];
  const fullRevisions: number[] = [];
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId, extension: {
    /** Both projections maintain the same revision fact. */
    factKinds: [kind],
    ...(mode === 'world-only' ? {} : {
      /** Accept or decline the initial publication, the only journal event here. */
      async projectEvent(event: import('../src/index.js').InventoryCommittedEvent) {
        eventRevisions.push(event.recordSequence);
        return mode === 'event-declines' ? undefined
          : [inventoryOnceStateFact(kind, 'current', event.recordSequence)];
      },
    }),
    /** Publish the actual accepted world revision, even when no journal event was created. */
    projectWorld(world) {
      fullRevisions.push(world.revision);
      return [inventoryOnceStateFact(kind, 'current', world.revision)];
    },
  } });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.catalog.publish({ operationId: 'publish', occurredAtEpochMs: 1 });
  const facts = new InventoryOnceIndexedState(port, namespaceId);
  expect(await facts.value(kind, 'current')).toBe(1);
  expect(eventRevisions).toEqual(mode === 'world-only' ? [] : [1]);
  const unchanged = { operationId: 'no-change', occurredAtEpochMs: 2, extension: { itemRevisions: [item] } };
  const result = await inventory.catalog.extend(unchanged);
  expect(result).toMatchObject({ published: false, replayed: false, receipt: { worldRevision: 2 } });
  expect(result.event).toBeUndefined();
  expect(await facts.value(kind, 'current')).toBe(result.receipt.worldRevision);
  expect((await storage.readSegmentedStockHead()).recordSequence).toBe(1);
  expect(eventRevisions).toEqual(mode === 'world-only' ? [] : [1]);
  expect(fullRevisions.filter(revision => revision === 2)).toHaveLength(1);
  expect(await inventory.catalog.extend(unchanged)).toEqual({ ...result, replayed: true });
  expect(fullRevisions.filter(revision => revision === 2)).toHaveLength(1);
});

it.each([
  ['ancestry', 'publication'],
  ['positions', 'publication'],
  ['ancestry', 'stable-error'],
  ['positions', 'stable-error'],
] as const)('keeps %s reads coherent across %s', async (read, mode) => {
  const { port } = shortPagePort();
  const namespaceId = 'placement-snapshot';
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const writer = createInventoryOnce({
    storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId }),
    catalog, clock: { nowEpochMs: () => 20 },
  });
  await writer.stock.receive({ operationId: 'stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'A' }, amount: stockAmount('1', 'piece') });
  await writer.placement.move({ operationId: 'initial-edge', occurredAtEpochMs: 2, nodeId: 'A', into: 'B' });
  expect(await writer.read.placementAncestry('A')).toEqual(['A', 'B']);
  const original = new Error('placement query unavailable');
  let aReads = 0;
  const readerPort: InventoryOnceAtomicDocumentPort = {
    ...port,
    /** Pause after capturing the old edge but before the next exact parent read. */
    async read(family, id) {
      const row = await port.read(family, id);
      if (row?.recordKind !== 'placement' || row.recordKey !== 'A') return row;
      if (++aReads !== 1) return row;
      if (mode === 'stable-error') throw original;
      // Both legal publications leave an acyclic forest. Mixing old A→B and new B→A does not.
      await writer.placement.move({ operationId: 'move-A-out', occurredAtEpochMs: 3, nodeId: 'A', into: 'yard' });
      await writer.placement.move({ operationId: 'move-B-under-A', occurredAtEpochMs: 4, nodeId: 'B', into: 'A' });
      return row;
    },
  };
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: readerPort, namespaceId });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  const world = vi.spyOn(storage, 'readWorld').mockRejectedValue(new Error('Indexed reads must not fall back to the whole world.'));
  const result = read === 'ancestry'
    ? inventory.read.placementAncestry('A')
    : inventory.read.positions({ itemId: 'supply', withinPlacementNodeIds: ['yard'] }).then(
      /** Use the public position's exact placement identity. */
      positions => positions.map(position => position.key.placementNodeId)
    );
  if (mode === 'stable-error') {
    await expect(result).rejects.toBe(original);
    expect(aReads).toBe(1);
  } else {
    await expect(result).resolves.toEqual(read === 'ancestry' ? ['A', 'yard'] : ['A']);
    expect(aReads).toBe(2);
    expect(await writer.read.placementAncestry('B')).toEqual(['B', 'A', 'yard']);
  }
  expect(world).not.toHaveBeenCalled();
});

it.each([
  ['expect-parent', 'matching'],
  ['direct-parent', 'matching'],
  ['direct-parent', 'matching-after-move'],
  ['direct-parent', 'different-intent-after-move'],
  ['expect-parent', 'different-operation'],
  ['direct-parent', 'different-operation'],
  ['direct-parent', 'different-intent'],
] as const)('distinguishes a concurrent placement receipt from changed topology (%s, %s)', async (check, race) => {
  const { port } = shortPagePort();
  const namespaceId = 'placement-replay';
  const active = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const other = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const peer = createInventoryOnce({ storage: other, clock: { nowEpochMs: () => 20 } });
  const caller = createInventoryOnce({ storage: active, clock: { nowEpochMs: () => 30 } });
  for (const nodeId of ['parcel', 'old', 'target', 'later']) {
    await peer.placement.define({ operationId: nodeId + '-definition', occurredAtEpochMs: 1, nodeId,
      placementNode: { acceptsPlacement: true } });
  }
  await peer.placement.move({ operationId: 'initial', occurredAtEpochMs: 2, nodeId: 'parcel', into: 'old' });
  const authored = { operationId: 'move', occurredAtEpochMs: 3, nodeId: 'parcel', into: 'target',
    ...(check === 'expect-parent' ? { expectedParent: 'old' } : {}) };
  const peerInput = { ...authored, ...(race === 'different-operation' ? { operationId: 'peer-move' } : {}),
    ...(race === 'different-intent' || race === 'different-intent-after-move' ? { reason: 'peer intent' } : {}) };
  const commit = active.commitSegmentedPlacementChange.bind(active), read = port.read.bind(port);
  let entered = false, published: Awaited<ReturnType<typeof peer.placement.move>> | undefined;
  vi.spyOn(active, 'commitSegmentedPlacementChange').mockImplementation(async input => {
    entered = true;
    return commit(input);
  });
  vi.spyOn(port, 'read').mockImplementation(async (family, id) => {
    const observed = await read(family, id);
    // Race after the writer captured its claim head. Its original receipt miss can now be reused.
    if (entered && !published && family === INVENTORY_ONCE_HEAD_CLASS) {
      entered = false;
      published = await peer.placement.move(peerInput);
      if (race === 'matching-after-move' || race === 'different-intent-after-move')
        await peer.placement.move({ operationId: 'later-move', occurredAtEpochMs: 4, nodeId: 'parcel', into: 'later' });
    }
    return observed;
  });
  const before = await active.readSegmentedStockHead();
  const move = caller.placement.move(authored);
  if (race === 'matching' || race === 'matching-after-move') {
    const result = await move;
    expect(result).toEqual({ ...published, replayed: true });
  } else {
    const message = race === 'different-intent-after-move' ? 'retried with changed intent' :
      race === 'different-intent' ? 'different frozen intent' :
      check === 'expect-parent' ? 'changed from the expected authorized parent' : 'already at its requested direct parent';
    await expect(move).rejects.toThrow(message);
  }
  expect(published?.replayed).toBe(false);
  const movedAgain = race === 'matching-after-move' || race === 'different-intent-after-move';
  expect((await active.readSegmentedStockHead()).recordSequence).toBe(before.recordSequence + (movedAgain ? 2 : 1));
  expect(await caller.read.placementAncestry('parcel')).toEqual(['parcel', movedAgain ? 'later' : 'target']);
});

it('does not serve cached topology after the shared publication checker reports replacement', async () => {
  const { port } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'placement-expiry' });
  const inventory = createInventoryOnce({ storage, clock: { nowEpochMs: () => 20 } });
  await inventory.placement.move({ operationId: 'initial', occurredAtEpochMs: 1, nodeId: 'parcel', into: 'old' });
  const captured = await storage.readProjectionSegments(), placement = captured.placement;
  expect(await placement.revision()).toBe(captured.head.worldRevision);
  expect(await placement.ancestry('parcel')).toEqual(['parcel', 'old']);
  const oldRoot = await placement.contentRoot();
  expect(await captured.positions.revision()).toBe(captured.head.worldRevision);
  await inventory.placement.move({ operationId: 'moved', occurredAtEpochMs: 2, nodeId: 'parcel', into: 'new' });
  const published = captured.head.worldRevision + 1;
  expect(await captured.positions.revision()).toBe(published);
  expect(await placement.revision()).toBe(published);
  expect(() => placement.contentRoot()).toThrow(InventoryWorldRevisionConflictError);
  await expect(placement.ancestry('parcel')).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  await expect(placement.parentNodeId('parcel')).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  await expect(placement.childNodeIds('old')).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  await expect(placement.subtreeNodeIds('old')).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  await expect(placement.materialize()).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  const fresh = await storage.readPlacementSegment();
  expect(await fresh.revision()).toBe(published);
  expect(await fresh.ancestry('parcel')).toEqual(['parcel', 'new']);
  expect(await fresh.contentRoot()).not.toBe(oldRoot);
});

it.each(['concurrent-publication', 'stable-read-error'] as const)(
  'plans a real placement move across %s without changing the publication contract',
  async mode => {
    const { port } = shortPagePort();
    const namespaceId = 'placement-planning-attempt';
    const peer = createInventoryOnce({
      storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId }),
      clock: { nowEpochMs: () => 20 },
    });
    for (const nodeId of ['X', 'A', 'B', 'Y'])
      await peer.placement.define({ operationId: nodeId + '-definition', occurredAtEpochMs: 1, nodeId,
        placementNode: { acceptsPlacement: true } });
    await peer.placement.move({ operationId: 'x-to-a', occurredAtEpochMs: 2, nodeId: 'X', into: 'A' });
    await peer.placement.move({ operationId: 'a-to-b', occurredAtEpochMs: 3, nodeId: 'A', into: 'B' });
    const original = new Error('stable parent read failed');
    /** Count the original A edge and the first read of A in the retry. */
    let parentReads = 0;
    const readerPort: InventoryOnceAtomicDocumentPort = {
      ...port,
      /** Keep the old A edge while the peer independently publishes valid ancestry. */
      async read(family, id) {
        const row = await port.read(family, id);
        if (row?.recordKind !== 'placement' || row.recordKey !== 'A' || ++parentReads !== 1) return row;
        if (mode === 'stable-read-error') throw original;
        await peer.placement.unplace({ operationId: 'unplace-a', occurredAtEpochMs: 4, nodeId: 'A' });
        await peer.placement.move({ operationId: 'b-to-a', occurredAtEpochMs: 5, nodeId: 'B', into: 'A' });
        return row;
      },
    };
    const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: readerPort, namespaceId });
    const caller = createInventoryOnce({ storage, clock: { nowEpochMs: () => 30 } });
    const before = await storage.readSegmentedStockHead();
    const result = caller.placement.move({ operationId: 'x-to-y', occurredAtEpochMs: 6, nodeId: 'X', into: 'Y' });
    if (mode === 'stable-read-error') {
      await expect(result).rejects.toBe(original);
      expect(await storage.readOperation('x-to-y')).toBeUndefined();
      expect((await storage.readSegmentedStockHead()).recordSequence).toBe(before.recordSequence);
      expect(parentReads).toBe(1);
    } else {
      await expect(result).resolves.toMatchObject({ replayed: false });
      expect((await storage.readSegmentedStockHead()).recordSequence).toBe(before.recordSequence + 3);
      expect(await caller.read.placementAncestry('X')).toEqual(['X', 'Y']);
      expect(await peer.read.placementAncestry('B')).toEqual(['B', 'A']);
      expect(parentReads).toBeGreaterThanOrEqual(2);
    }
  }
);

it('retires the position view once a sibling checks the replacement publication', async () => {
  const { port } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'position-expiry' });
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 20 } });
  await inventory.stock.receive({ operationId: 'stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'parcel' }, amount: stockAmount('1', 'piece') });
  await inventory.placement.move({ operationId: 'placement', occurredAtEpochMs: 2, nodeId: 'parcel', into: 'old' });
  const captured = await storage.readProjectionSegments();
  const selector = { itemId: 'supply', withinPlacementNodeIds: ['old'] };
  expect(await captured.positions.revision()).toBe(captured.head.worldRevision);
  const originalPositions = await captured.positions.queryPositions(selector);
  if (!originalPositions) throw new Error('The adapter did not read the supported scoped selector.');
  expect(originalPositions).toMatchObject([{ key: { placementNodeId: 'parcel' } }]);
  const positionRoot = await captured.positions.contentRoot();
  expect(await captured.placement.revision()).toBe(captured.head.worldRevision);
  await inventory.placement.move({ operationId: 'replace-parent', occurredAtEpochMs: 3, nodeId: 'parcel', into: 'new' });
  expect(await captured.placement.revision()).toBe(captured.head.worldRevision + 1);
  await expect(captured.positions.queryPositions(selector)).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  expect(() => captured.positions.contentRoot()).toThrow(InventoryWorldRevisionConflictError);
  await expect(captured.lotExpiryEvidence(originalPositions)).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  const fresh = await storage.readPositionSegment();
  // A placement-only change can invalidate ancestry selection without changing the position root.
  expect(await fresh.contentRoot()).toBe(positionRoot);
  expect(await fresh.queryPositions(selector)).toEqual([]);
  expect(await fresh.queryPositions({ ...selector, withinPlacementNodeIds: ['new'] }))
    .toMatchObject([{ key: { placementNodeId: 'parcel' } }]);
});

it('does not return an in-flight selector after a sibling observes replacement', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'position-in-flight-expiry';
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const peer = createInventoryOnce({
    storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId }),
    catalog, clock: { nowEpochMs: () => 20 },
  });
  await peer.stock.receive({ operationId: 'stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'parcel' }, amount: stockAmount('1', 'piece') });
  await peer.placement.move({ operationId: 'placement', occurredAtEpochMs: 2, nodeId: 'parcel', into: 'old' });
  /** Observe the replacement from the sibling capability while the query is waiting on its parent row. */
  let observeReplacement: (() => Promise<void>) | undefined;
  const readerPort: InventoryOnceAtomicDocumentPort = {
    ...port,
    /** Capture the previously published edge before the peer changes it. */
    async read(family, id) {
      const row = await port.read(family, id);
      if (row?.recordKind === 'placement' && row.recordKey === 'parcel' && observeReplacement) {
        const observe = observeReplacement;
        observeReplacement = undefined;
        await observe();
      }
      return row;
    },
  };
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: readerPort, namespaceId });
  const captured = await storage.readProjectionSegments();
  expect(await captured.placement.revision()).toBe(captured.head.worldRevision);
  /** Let the sibling observe the new revision before the earlier parent read returns. */
  observeReplacement = async () => {
    await peer.placement.move({ operationId: 'replace-parent', occurredAtEpochMs: 3, nodeId: 'parcel', into: 'new' });
    expect(await captured.placement.revision()).toBe(captured.head.worldRevision + 1);
  };
  await expect(captured.positions.queryPositions({ itemId: 'supply', withinPlacementNodeIds: ['old'] }))
    .rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
  expect(observeReplacement).toBeUndefined();
});

it('uses sparse genealogy indexes and catalogue key ranges across initial indexing, native writes and reopening', async () => {
  const { port, rows } = shortPagePort();
  const namespaceId = 'current-indexed-columns';
  const catalog = createTabletCatalog();
  const seed = createTestInventory(undefined, catalog);
  const original = loosePosition('work', { serialId: 'initial-input' });
  const transformed = loosePosition('work', { serialId: 'initial-output' });
  const amount = stockAmount('1', 'piece');
  await seed.stock.receive({ operationId: 'seed-serial', occurredAtEpochMs: time0, to: original, amount });
  await seed.stock.transform({ operationId: 'seed-transform', occurredAtEpochMs: time1,
    consume: [{ position: original, amount }], produce: [{ position: transformed, amount }] });
  const initial = createAtomicDocumentInventoryOnceDurableStorage({
    documents: port, namespaceId, initialWorld: await seed.read.world(),
  });
  const inventory = createTestInventory(initial, catalog);
  const initialPackages = await inventory.read.packagingRevisions({ itemId: 'item-a' });
  expect(initialPackages).toHaveLength(2);
  const next = loosePosition('work', { serialId: 'native-output' });
  await inventory.stock.transform({ operationId: 'native-transform', occurredAtEpochMs: time1,
    consume: [{ position: transformed, amount }], produce: [{ position: next, amount }] });

  const reopened = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const current = createTestInventory(reopened, catalog);
  const memberships = vi.spyOn(port, 'readStateRecords');
  expect(await current.read.packagingRevisions({ itemId: 'item-a' })).toEqual(initialPackages);
  const pages = memberships.mock.calls.filter(([q]) => q.recordKind === 'catalog-index');
  expect(pages.length).toBeGreaterThan(0);
  for (const [query] of pages) {
    expect(query.afterKey).toBeTruthy();
    expect(query.beforeKey).toBeTruthy();
  }
  memberships.mockRestore();
  expect(await current.read.positions({ itemId: 'item-a' })).toMatchObject([{ key: { serialId: 'native-output' } }]);
  const queries = vi.spyOn(port, 'readStateRecords');
  expect(await current.read.positions({ itemId: 'item-a', serialIds: ['initial-output', 'native-output'] }))
    .toMatchObject([{ key: { serialId: 'native-output' } }]);
  // Even a capped adapter should receive one serial union, with one cursor for its next page.
  const firstPages = queries.mock.calls.filter(([q]) => q.recordKind === 'position' && !q.afterKey);
  expect(firstPages).toHaveLength(1);
  expect(firstPages[0]?.[0].serialIds).toEqual(['initial-output', 'native-output']);
  queries.mockRestore();

  /** Check the physical columns using the same exact-index adapter code as native planners. */
  const state = new InventoryOnceIndexedState(port, namespaceId);
  const head = await reopened.readSegmentedStockHead();
  const reader = new InventoryOnceIndexedReaders(state, head.worldRevision, emptyInventoryOnceStateRoots(),
    /** No revision advances during this exact fixture read. */
    async () => head.worldRevision);
  expect(await reader.outgoingGenealogy({ kind: InventoryTraceabilityNodeKind.Serial, id: 'initial-input' }))
    .toMatchObject([{ to: { id: 'initial-output' } }]);
  expect(await reader.outgoingGenealogy({ kind: InventoryTraceabilityNodeKind.Serial, id: 'initial-output' }))
    .toMatchObject([{ to: { id: 'native-output' } }]);

  const stored = [...rows.values()].filter(row => row.namespaceId === namespaceId && row.recordKind !== undefined);
  expect(stored.length).toBeGreaterThan(0);
  const positions = stored.filter(row => row.recordKind === 'position' && row.present);
  expect(positions.length).toBeGreaterThan(0);
  for (const position of positions) {
    expect(position).not.toHaveProperty('genealogyFromNodeIdentity');
    expect(position).not.toHaveProperty('positionId');
    expect(position).not.toHaveProperty('activeThrough');
  }
  expect(stored.some(row => row.recordKind === 'traceability-relation' && row.genealogyFromNodeIdentity)).toBe(true);
});

it.each(['operation', 'migration'] as const)('retries a canonical %s after an unrelated claim only advances the fence epoch', async (kind) => {
  const { rows, port } = shortPagePort();
  const namespaceId = 'canonical-unrelated-abort-' + kind;
  const { storage, catalog, draft } = await compactInventoryFixture(namespaceId, port);
  expect(await storage.commitSegmentedStockEvent(draft)).toBeDefined();
  const base = await storage.readSegmentedStockHead();
  const operationId = 'canonical-target';
  const peerId = 'canonical-peer';
  const pause = new Error('pause unrelated canonical claim before writing');
  const peerStorage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port,
    failpoint({ stage, timing, operationId: id }) {
      if (id === peerId && stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
    },
  });
  const peer = createInventoryOnce({ storage: canonicalForwardingStorage(peerStorage), catalog,
    clock: { nowEpochMs: () => 24 },
  });
  const position = { itemId: 'item', placementNodeId: 'source' };
  /** Keep the exact CAS column values until both observed epochs can be checked. */
  const attempts: Array<InventoryOnceAtomicDocument[string] | undefined> = [];
  const target = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Interrupt only the first target claim with an unrelated abort. */
    async compareAndSet(family, id, expected, replacement) {
      if (family === INVENTORY_ONCE_HEAD_CLASS && replacement.fenceId === operationId) {
        attempts.push(expected.fenceEpoch);
        if (attempts.length === 1) {
          expect(rows.get(JSON.stringify([family, id]))?.worldRoot).toBe('');
          await expect(peer.stock.receive({ operationId: peerId, occurredAtEpochMs: 4,
            to: position, amount: stockAmount('3', 'piece') })).rejects.toBe(pause);
          await storage.abort(peerId);
          expect(rows.get(JSON.stringify([family, id]))?.worldRoot).not.toBe('');
          expect(await storage.readSegmentedStockHead()).toEqual(base);
        }
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  if (kind === 'operation') {
    const inventory = createInventoryOnce({ catalog, storage: canonicalForwardingStorage(target),
      clock: { nowEpochMs: () => 25 } });
    await inventory.stock.receive({ operationId, occurredAtEpochMs: 5, to: position, amount: stockAmount('2', 'piece') });
    expect(await storage.readOperation(operationId)).toMatchObject({ state: 'completed' });
  } else {
    const plan = defineInventoryMigration({ catalog, declaration: {
      migrationId: operationId, sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
    } });
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
    await applyInventoryMigrationPlan({ catalog, storage: target, plan, dryRun, clock: { nowEpochMs: () => 25 } });
    expect(await storage.readMigrationManifest(operationId)).toMatchObject({ state: 'completed' });
  }
  expect(attempts).toHaveLength(2);
  const [firstEpoch, retryEpoch] = attempts;
  if (typeof firstEpoch !== 'number' || typeof retryEpoch !== 'number')
    throw new Error('Both canonical claims must compare a numeric fence epoch.');
  expect(retryEpoch).toBeGreaterThan(firstEpoch);
  expect(await storage.readOperation(peerId)).toMatchObject({ state: 'aborted' });
  expect((await storage.readSegmentedStockHead()).worldRevision).toBe(base.worldRevision + 1);
});

it.each(['operation', 'migration'] as const)('never reclaims an aborted canonical %s during an epoch retry', async kind => {
  const { port } = shortPagePort();
  const namespaceId = 'canonical-abort-during-retry-' + kind;
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const base = await storage.readSegmentedStockHead();
  const targetId = 'target';
  const clock = { nowEpochMs: () => 25 };
  const receipt = {
    occurredAtEpochMs: 5, to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('2', 'piece'),
  };
  const plan = defineInventoryMigration({ catalog, declaration: {
    migrationId: targetId, sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
  } });
  const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
  /** Use the real planners for both contenders, including the same frozen intent. */
  function submit(writer: typeof storage) {
    if (kind === 'migration') return applyInventoryMigrationPlan({ catalog, storage: writer, plan, dryRun, clock });
    return createInventoryOnce({ storage: canonicalForwardingStorage(writer), catalog, clock })
      .stock.receive({ ...receipt, operationId: targetId });
  }
  const pause = new Error('peer stopped after acquiring the fence');
  const peer = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port,
    /** Leave a real applying plan for the other adapter to abort. */
    failpoint({ stage, timing }) {
      if (timing === 'after' &&
          (stage === InventoryStorageWriteStage.Begin || stage === InventoryStorageWriteStage.MigrationBegin)) throw pause;
    },
  });
  const peerInventory = createInventoryOnce({ storage: canonicalForwardingStorage(peer), catalog, clock });
  /** Schedule an exact abort only after a genuine epoch loss and an empty receipt read. */
  let phase: 'initial' | 'lost' | 'observed' | 'aborted' = 'initial';
  const contender = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Make the original CAS lose to a different identity without advancing the revision. */
    async compareAndSet(family, id, expected, replacement) {
      if (phase === 'initial' && family === INVENTORY_ONCE_HEAD_CLASS && replacement.fenceId === targetId) {
        await expect(peerInventory.stock.receive({ ...receipt, operationId: 'unrelated' })).rejects.toBe(pause);
        await storage.abort('unrelated');
        phase = 'lost';
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
    /** Return the captured result even if another caller finishes before this read resumes. */
    async read(family, id) {
      const row = await port.read(family, id);
      if (phase === 'lost' && family === INVENTORY_ONCE_HEAD_CLASS) phase = 'observed';
      if (phase === 'observed' && family === INVENTORY_ONCE_HISTORY_CLASS && !row) {
        await expect(submit(peer)).rejects.toBe(pause);
        if (kind === 'migration') await storage.abortMigrationManifest(targetId);
        else await storage.abort(targetId);
        phase = 'aborted';
      }
      return row;
    },
  } });
  await expect(submit(contender)).rejects.toThrow(/aborted/i);
  expect(phase).toBe('aborted');
  // Rejection alone is insufficient. A new applying fence over the abort strands every later writer.
  const reopened = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port });
  expect(await reopened.readSegmentedStockHead()).toEqual(base);
  const inventory = createInventoryOnce({ storage: reopened, catalog, clock });
  await inventory.stock.receive({ ...receipt, operationId: 'independent' });
  expect(await reopened.readSegmentedStockHead()).toMatchObject({
    worldRevision: base.worldRevision + 1, recordSequence: base.recordSequence + 1,
  });
  await expect(submit(reopened)).rejects.toThrow(/aborted/i);
});

describe.each(['operation', 'migration'] as const)('cold %s resume during catalogue materialization', kind => {
  it.each(['completed', 'aborted', 'no receipt', 'read error'] as const)('handles %s', async outcome => {
    const { port } = shortPagePort();
    const namespaceId = 'cold-resume-' + kind + '-' + outcome;
    const { storage, catalog, head } = await compactInventoryFixture(namespaceId, port);
    const id = 'interrupted';
    const clock = clockAt(30);
    const pause = new Error('stop after the canonical claim');
    const paused = createAtomicDocumentInventoryOnceDurableStorage({
      /** Use the native catalogue already published in this namespace. */
      namespaceId,
      /** Keep the original checkpoint and its native deltas across reopens. */
      documents: port,
      /** Leave the complete plan on the head before either worker starts staging it. */
      failpoint({ stage, timing }) {
        if (timing === 'after' &&
            (stage === InventoryStorageWriteStage.Begin || stage === InventoryStorageWriteStage.MigrationBegin)) throw pause;
      },
    });
    if (kind === 'operation') {
      const inventory = createInventoryOnce({ storage: canonicalForwardingStorage(paused), catalog, clock });
      await expect(inventory.stock.receive({
        /** Both callers resume this receipt. */
        operationId: id,
        /** The receipt follows the source definition. */
        occurredAtEpochMs: 3,
        /** Use the published item and placement. */
        to: { itemId: 'item', placementNodeId: 'source' },
        /** A second publication would double this quantity. */
        amount: stockAmount('2', 'piece'),
      })).rejects.toBe(pause);
    } else {
      const plan = defineInventoryMigration({ catalog, declaration: {
        /** Both callers resume this manifest. */
        migrationId: id,
        /** External source for the empty opening snapshot. */
        sourceSystem: 'validated-source',
        /** The cutover precedes the later catalogue publication. */
        cutoverAtEpochMs: 10,
        /** Isolate manifest publication from new journal events. */
        openingStock: [],
      } });
      const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
      await expect(applyInventoryMigrationPlan({ catalog, storage: paused, plan, dryRun, clock })).rejects.toBe(pause);
    }

    /** Resume the exact frozen identity without running either command planner again. */
    function resume(writer: typeof storage) {
      return kind === 'operation'
        ? resumeInventoryDurableOperation(writer, id)
        : resumeInventoryMigrationManifest(writer, id);
    }
    /** Inject failures at the port without altering the stored world or inventing history. */
    const fault = outcome === 'no receipt'
      ? new InventoryCatalogRevisionConflictError(INVENTORY_EMPTY_CATALOG_ROOT, head.catalogRoot)
      : new Error('catalogue page unavailable');
    /** Keep the peer's original result for an exact comparison after the next publication. */
    let completed: Awaited<ReturnType<typeof resume>> | undefined;
    /** Interrupt the first catalogue page on a fresh adapter with no cached base world. */
    let interrupted = false;
    const cold = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
      ...port,
      /** Let the peer release the fence after the old catalogue was selected. */
      async readStateRecords(input) {
        const page = await port.readStateRecords(input);
        if (interrupted || input.recordKind !== InventoryOnceStateRecordKind.CatalogRecord) return page;
        interrupted = true;
        // No peer has released the fence. Propagate the conflict and keep the plan repairable.
        if (outcome === 'no receipt') throw fault;
        if (outcome === 'aborted') {
          const aborted = kind === 'operation' ? await storage.abort(id) : await storage.abortMigrationManifest(id);
          expect(aborted.state).toBe('aborted');
        } else {
          completed = await resume(storage);
        }
        const next = defineScalarInventoryItem({ itemId: 'other', revisionId: 'other-v1', unit: 'piece' });
        await createInventoryOnce({ storage, clock }).catalog.extend({
          /** Give the newer publication a distinct receipt. */
          operationId: 'new-catalogue',
          /** Publish after the interrupted work. */
          occurredAtEpochMs: 15,
          /** Add an unrelated item so the old catalogue root becomes unavailable. */
          extension: { itemRevisions: [next], activeItemRevisionIds: { other: next.revisionId } },
        });
        expect((await storage.readSegmentedStockHead()).catalogRoot).not.toBe(head.catalogRoot);
        if (outcome === 'read error') throw fault;
        return page;
      },
    } });

    // Migration resume also calls complete, so check the stage result before that call can mask it.
    const stage = vi.spyOn(cold, 'writeMigrationWorld');
    const result = resume(cold);
    if (outcome === 'completed') {
      const retained = await result;
      expect(completed).toBeDefined();
      expect(retained).toEqual(completed);
      if (kind === 'migration') expect(stage).toHaveResolvedWith(completed);
    } else if (outcome === 'aborted') {
      await expect(result).rejects.toThrow(kind === 'operation'
        ? 'Aborted inventory operation cannot complete.' : 'Aborted inventory migration cannot be staged.');
    } else {
      await expect(result).rejects.toBe(fault);
    }
    expect(interrupted).toBe(true);
    if (outcome === 'no receipt') {
      expect(await storage.readSegmentedStockHead()).toEqual(head);
      await resume(storage);
    }
    // A completed empty migration advances the world without appending a journal event.
    const targetPublished = outcome !== 'aborted';
    const catalogueEvents = outcome === 'no receipt' ? 0 : 1;
    expect(await storage.readSegmentedStockHead()).toMatchObject({
      /** Each successful publication advances the world once. */
      worldRevision: head.worldRevision + catalogueEvents + (targetPublished ? 1 : 0),
      /** Only the receipt and the later catalogue contribute events. */
      recordSequence: head.recordSequence + catalogueEvents + (kind === 'operation' && targetPublished ? 1 : 0),
    });
  });
});

describe.each(['operation', 'migration'] as const)('cold %s begin after a peer retires the cached world', kind => {
  it.each(['new publication', 'read error'] as const)('handles %s', async outcome => {
    const { port } = shortPagePort();
    const namespaceId = 'cold-begin-' + kind + '-' + outcome;
    const { storage, catalog, head } = await compactInventoryFixture(namespaceId, port);
    const clock = clockAt(30);
    const receipt = {
      occurredAtEpochMs: 5, to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('2', 'piece'),
    };
    const pause = new Error('peer stopped after acquiring the fence');
    const peer = createInventoryOnce({ catalog, clock, storage: canonicalForwardingStorage(
      createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port,
        /** Leave an unrelated canonical claim for the other adapter to abort. */
        failpoint({ stage, timing }) {
          if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
        },
      })) });
    const fault = new Error('catalogue page unavailable');
    /** Interrupt only the catalogue read that begin performs after its cached world is retired. */
    let phase: 'planning' | 'retired' | 'interrupted' = 'planning';
    const target = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
      ...port,
      /** Publish another definition, or fail, while begin is reloading its base. */
      async readStateRecords(input) {
        const page = await port.readStateRecords(input);
        if (phase !== 'retired' || input.recordKind !== InventoryOnceStateRecordKind.CatalogRecord) return page;
        phase = 'interrupted';
        if (outcome === 'read error') throw fault;
        const next = defineScalarInventoryItem({ itemId: 'other', revisionId: 'other-v1', unit: 'piece' });
        await createInventoryOnce({ storage, clock }).catalog.extend({
          operationId: 'new-catalogue', occurredAtEpochMs: 15,
          extension: { itemRevisions: [next], activeItemRevisionIds: { other: next.revisionId } },
        });
        return page;
      },
    },
      /** Materialize the same revision's world root after planning and before begin captures its head. */
      async failpoint({ stage, timing }) {
        if (phase !== 'planning' || timing !== 'before' ||
            (stage !== InventoryStorageWriteStage.Begin && stage !== InventoryStorageWriteStage.MigrationBegin)) return;
        await expect(peer.stock.receive({ ...receipt, operationId: 'unrelated' })).rejects.toBe(pause);
        await storage.abort('unrelated');
        expect(await storage.readSegmentedStockHead()).toEqual(head);
        phase = 'retired';
      },
    });

    let result: Promise<unknown>;
    if (kind === 'operation') {
      result = createInventoryOnce({ storage: canonicalForwardingStorage(target), clock })
        .stock.receive({ ...receipt, operationId: 'target' });
    } else {
      const plan = defineInventoryMigration({ catalog, declaration: {
        migrationId: 'target', sourceSystem: 'validated-source', cutoverAtEpochMs: 10, openingStock: [],
      } });
      const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: await storage.readWorld() });
      result = applyInventoryMigrationPlan({ catalog, storage: target, plan, dryRun, clock });
    }
    // An operation can plan again. A migration must be reviewed against the new base.
    if (outcome === 'read error') await expect(result).rejects.toBe(fault);
    else if (kind === 'migration') await expect(result).rejects.toBeInstanceOf(InventoryWorldRevisionConflictError);
    else await result;
    expect(phase).toBe('interrupted');
    /** The catalogue publication and a retried receipt each append one event. */
    const published = outcome === 'read error' ? 0 : kind === 'operation' ? 2 : 1;
    expect(await storage.readSegmentedStockHead()).toMatchObject({
      worldRevision: head.worldRevision + published, recordSequence: head.recordSequence + published,
    });
  });
});

it.each(['completed', 'aborted during the claim'] as const)('rejects a migration opening whose operation is already %s', async outcome => {
  const { port } = shortPagePort();
  const namespaceId = 'migration-operation-' + outcome;
  const { storage, catalog } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  /** Compile an ordinary opening through the public migration producer. */
  const compile = (migrationId: string) => defineInventoryMigration({ catalog, declaration: {
    migrationId, sourceSystem: 'validated-source', cutoverAtEpochMs: 10,
    openingStock: [{ openingId: 'opening', position: { itemId: 'item', placementNodeId: 'source' },
      amount: stockAmount('2', 'piece'), itemRevisionId: 'item-v1', source: { sourceType: 'stock', sourceId: 'opening' } }],
  } });
  const plan = compile('colliding');
  const operationId = plan.events[0]!.operationId;
  const inventory = createInventoryOnce({ storage, catalog, clock });
  if (outcome === 'completed') {
    const receipt = await inventory.catalog.extend({ operationId, occurredAtEpochMs: 5, extension: {} });
    expect(receipt.event).toBeUndefined();
  }
  const pause = new Error('peer stopped after acquiring the fence');
  const peer = createInventoryOnce({ catalog, clock, storage: canonicalForwardingStorage(
    createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port,
      /** Leave the opening's operation applying until the other adapter aborts it. */
      failpoint({ stage, timing }) {
        if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
      },
    })) });
  /** Count migration claims that reach the shared head. */
  let claims = 0;
  const target = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Retain an aborted receipt at the same revision after the first ownership check. */
    async compareAndSet(family, id, expected, replacement) {
      if (family === INVENTORY_ONCE_HEAD_CLASS && replacement.fenceId === 'colliding') {
        claims++;
        if (outcome !== 'completed' && claims === 1) {
          await expect(peer.stock.receive({ operationId, occurredAtEpochMs: 5,
            to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('1', 'piece') })).rejects.toBe(pause);
          await storage.abort(operationId);
        }
      }
      return port.compareAndSet(family, id, expected, replacement);
    },
  } });
  const targetWorld = await storage.readWorld();
  const head = await storage.readSegmentedStockHead();
  const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld });
  await expect(applyInventoryMigrationPlan({ catalog, storage: target, plan, dryRun, clock })).rejects.toThrow('already retained');
  expect(claims).toBe(outcome === 'completed' ? 0 : 1);
  expect(await storage.readMigrationManifest('colliding')).toBeUndefined();
  expect(await storage.readSegmentedStockHead()).toEqual(head);
  expect((await storage.readOperation(operationId))?.state).toBe(outcome === 'completed' ? 'completed' : 'aborted');

  // A different opening identity publishes once and replays its original manifest.
  const valid = compile('available');
  const validRun = dryRunInventoryMigration({ catalog, plan: valid, targetWorld });
  const published = await applyInventoryMigrationPlan({ catalog, storage: target, plan: valid, dryRun: validRun, clock });
  expect(published.revision).toBe(head.worldRevision + 1);
  expect(await applyInventoryMigrationPlan({ catalog, storage: target, plan: valid, dryRun: validRun, clock })).toEqual(published);
});

it.each(['same', 'changed'] as const)('handles a native owner claiming the %s command before canonical begin', async command => {
  const { port } = shortPagePort();
  const namespaceId = 'native-owner-' + command;
  const { storage, catalog, head } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const extension = (itemId: string) => ({
    operationId: 'extend', occurredAtEpochMs: 5,
    extension: {
      itemRevisions: [defineScalarInventoryItem({ itemId, revisionId: itemId + '-v1', unit: 'piece' })],
      activeItemRevisionIds: { [itemId]: itemId + '-v1' },
    },
  });
  const pause = new Error('native writer stopped after acquiring the fence');
  const native = createInventoryOnce({ clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: port,
    /** Leave the native plan applying on the shared head. */
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
    },
  }) });
  const canonical = canonicalForwardingStorage(createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port }));
  /** Let the native writer claim only after the canonical planner found no retained operation. */
  let claimed = false;
  const contender = createInventoryOnce({ catalog, clock, storage: {
    ...canonical,
    async begin(input) {
      if (!claimed) {
        claimed = true;
        await expect(native.catalog.extend(extension('other'))).rejects.toBe(pause);
      }
      return canonical.begin(input);
    },
  } });
  const result = contender.catalog.extend(extension(command === 'same' ? 'other' : 'different'));
  if (command === 'same') {
    await expect(result).resolves.toMatchObject({ replayed: true });
    expect(await storage.readSegmentedStockHead()).toMatchObject({ worldRevision: head.worldRevision + 1 });
  } else {
    await expect(result).rejects.toThrow('changed intent');
    expect((await storage.readOperation('extend'))?.state).toBe('applying');
  }
  expect(claimed).toBe(true);
});

it('resumes a transfer whose peer claims canonical publication before the native attempt', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'canonical-transfer-owner';
  /** A host that cannot project the event natively sends every transfer through canonical publication. */
  const extension: import('../src/document-storage-api.js').InventoryOnceDocumentExtension = {
    factKinds: ['transfer-summary'],
    projectWorld: () => [inventoryOnceStateFact('transfer-summary', 'selected', 'prepared')],
    async projectEvent(event) { return event.transferLifecycle ? undefined : []; },
  };
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const clock = clockAt(30);
  const native = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: port, extension });
  const inventory = createInventoryOnce({ storage: native, catalog, clock });
  const from = { itemId: 'supply', placementNodeId: 'store' };
  await inventory.stock.receive({ operationId: 'opening', occurredAtEpochMs: 1, to: from, amount: stockAmount('2', 'piece') });
  const input = { operationId: 'prepare', transferId: 't', occurredAtEpochMs: 2, transitPlacementNodeId: 'in-transit',
    destinationPlacementNodeId: 'other', lines: [{ lineId: 'one', from, amount: stockAmount('1', 'piece') }] };
  const pause = new Error('peer stopped after acquiring the fence');
  const peer = createInventoryOnce({ catalog, clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: port, extension,
    /** Leave the peer's canonical plan applying on the shared head. */
    failpoint({ stage, timing }) {
      if (stage === InventoryStorageWriteStage.Begin && timing === 'after') throw pause;
    },
  }) });
  const commit = native.commitSegmentedStockEvent.bind(native);
  const nativeCommit = vi.spyOn(native, 'commitSegmentedStockEvent').mockImplementationOnce(async (plan, onProjection) => {
    await expect(peer.transfers.prepare(input)).rejects.toBe(pause);
    return commit(plan, onProjection);
  });

  await expect(inventory.transfers.prepare(input)).resolves.toMatchObject({ replayed: true, transfer: { status: 'prepared' } });
  expect(nativeCommit).toHaveBeenCalled();
  expect((await native.readOperation(input.operationId))?.state).toBe('completed');
});

it.each(['retired root', 'unchanged root'] as const)('reports a failed recipe page read under a %s', async outcome => {
  const { port } = shortPagePort();
  const namespaceId = 'recipe-page-' + outcome;
  const { storage, head } = await compactInventoryFixture(namespaceId, port);
  const amount = { primary: { axisId: 'primary', quantity: parseQuantity('1', 'piece') }, independent: [] };
  const item = defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v1', unit: 'piece' });
  const recipe = defineInventoryTransformation({
    definition: { transformationId: 'recipe', revisionId: 'recipe-v1',
      inputs: [{ lineId: 'in', itemRevisionId: 'item-v1', amount }],
      outputs: [{ lineId: 'out', itemRevisionId: 'item-v1', amount }] },
    itemRevisions: [item],
  });
  const fault = new Error('recipe page unavailable');
  /** The peer publishes its pointer but stops before the definition row is durable. */
  const interrupted = new Error('peer stopped before writing the definition');
  let raced = false;
  const reader = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    async readStateRecords(input) {
      if (input.recordKind !== InventoryOnceStateRecordKind.CatalogRecord || raced) return port.readStateRecords(input);
      raced = true;
      if (outcome === 'unchanged root') throw fault;
      const peer = createInventoryOnce({ clock: clockAt(30), storage: createAtomicDocumentInventoryOnceDurableStorage({
        namespaceId, documents: {
          ...port,
          async create(family, id, row) {
            if (String(row.recordKey).includes('TransformationRevision","recipe-v1') ||
                String(row.recordKey).includes('transformation-revision","recipe-v1')) throw interrupted;
            return port.create(family, id, row);
          },
        },
      }) });
      await expect(peer.catalog.extend({ operationId: 'add-recipe', occurredAtEpochMs: 6, extension: {
        transformationRevisions: [recipe], activeTransformationRevisionIds: { recipe: 'recipe-v1' },
      } })).rejects.toBe(interrupted);
      return port.readStateRecords(input);
    },
  } });
  const result = reader.readActiveTransformationPage({ catalogRoot: head.catalogRoot, limit: 5 });
  if (outcome === 'unchanged root') await expect(result).rejects.toBe(fault);
  else await expect(result).rejects.toBeInstanceOf(InventoryCatalogRevisionConflictError);
  expect(raced).toBe(true);
});

it.each(['correct', 'plan correction', 'record history', 'plan history', 'unknown item'] as const)('resolves an authored default while a peer publishes its next revision (%s)', async command => {
  const { port } = shortPagePort();
  const namespaceId = 'authored-default-' + command;
  const { storage } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const seeded = createInventoryOnce({ storage, clock });
  const to = { itemId: 'item', placementNodeId: 'source' };
  const received = await seeded.stock.receive({ operationId: 'received', occurredAtEpochMs: 3, to, amount: stockAmount('5', 'piece') });
  /** The peer publishes its pointer but stops before the definition row is durable. */
  const interrupted = new Error('peer stopped before writing the definition');
  const peer = createInventoryOnce({ clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: {
      ...port,
      /** Leave only the new definition missing. */
      async create(family, id, row) {
        if (row.recordKey === JSON.stringify(['item-revision', 'item-v2'])) throw interrupted;
        return port.create(family, id, row);
      },
    },
  }) });
  /** Application callbacks run once even when their definitions are read again. */
  let callbacks = 0;
  let raced = false;
  /** Publish once, after the callback and before its first definition read. */
  const race = async (): Promise<void> => {
    if (!callbacks || raced) return;
    raced = true;
    await expect(peer.catalog.extend({ operationId: 'next-revision', occurredAtEpochMs: 4, extension: {
      itemRevisions: [defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v2', unit: 'piece' })],
      activeItemRevisionIds: { item: 'item-v2' },
    } })).rejects.toBe(interrupted);
  };
  const inventory = createInventoryOnce({ clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: {
      ...port,
      /** Race the first single-row definition read. */
      async read(family, id) { await race(); return port.read(family, id); },
      /** Race the first batched definition read. */
      async readMany(family, ids) { await race(); return port.readMany(family, ids); },
    },
  }) });
  /** Author one receipt without choosing its revision. */
  const receipt = (itemId: string): InventoryOnceOpeningReplacementInput => {
    callbacks++;
    return { occurredAtEpochMs: 3, to: { ...to, itemId }, amount: stockAmount('2', 'piece') };
  };
  const correction: InventoryOnceCorrectInput = { operationId: 'authored', occurredAtEpochMs: 5, reason: 'Correct the receipt.',
    correctsEventId: received.event.eventId, replaceWith: plans => plans.receive(receipt(command === 'unknown item' ? 'absent' : 'item')) };
  const history: InventoryOnceHistoricalRepairInput = { operationId: 'authored', occurredAtEpochMs: 5, reason: 'Record missed receipts.', assertions: [
    { assertionId: 'first', assert: plans => plans.receive(receipt('item')) },
    { assertionId: 'second', assert: plans => plans.issue({ occurredAtEpochMs: 4, from: plans.outputOf('first'), amount: stockAmount('1', 'piece') }) },
  ] };
  if (command === 'unknown item') {
    await expect(inventory.stock.correct(correction)).rejects.toThrow("Unknown active inventory item 'absent'");
  } else {
    const result = command === 'correct' ? await inventory.stock.correct(correction)
      : command === 'plan correction' ? await inventory.stock.planCorrection(correction)
      : command === 'record history' ? await inventory.stock.recordHistorical(history)
      : await inventory.stock.planHistorical(history);
    if (!('event' in result)) throw new Error('The authored command did not produce an event.');
    const drafts = result.event.correctionReplacement ? [result.event.correctionReplacement]
      : result.event.historicalRepair?.assertions.map(assertion => assertion.event);
    for (const draft of drafts ?? []) expect(draft.stockEffects[0]?.position.itemRevisionId).toBe('item-v2');
    expect(drafts).toHaveLength(command.endsWith('history') ? 2 : 1);
  }
  expect(raced).toBe(true);
  expect(callbacks).toBe(1);
});

it('replans a lot correction while a peer publishes the next item revision', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'lot-correction-race';
  const { storage } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  await createInventoryOnce({ storage, clock }).stock.receive({ operationId: 'received', occurredAtEpochMs: 3,
    to: { itemId: 'item', placementNodeId: 'source', lotId: 'lot' }, amount: stockAmount('5', 'piece'), lot: { expiresAtEpochMs: 500 } });
  /** The peer publishes its pointer but stops before the definition row is durable. */
  const interrupted = new Error('peer stopped before writing the definition');
  const peer = createInventoryOnce({ clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId, documents: {
      ...port,
      /** Leave only the new definition missing. */
      async create(family, id, row) {
        if (row.recordKey === JSON.stringify(['item-revision', 'item-v2'])) throw interrupted;
        return port.create(family, id, row);
      },
    },
  }) });
  const target = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId });
  const readOperation = target.readOperation.bind(target);
  let raced = false;
  vi.spyOn(target, 'readOperation').mockImplementation(/** Publish after the first attempt captures its head. */ async (operationId, capture) => {
    const retained = await readOperation(operationId, capture);
    if (!capture?.snapshot || raced) return retained;
    raced = true;
    await expect(peer.catalog.extend({ operationId: 'next-revision', occurredAtEpochMs: 4, extension: {
      itemRevisions: [defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v2', unit: 'piece' })],
      activeItemRevisionIds: { item: 'item-v2' },
    } })).rejects.toBe(interrupted);
    return retained;
  });
  const result = await createInventoryOnce({ storage: target, clock }).lots.correct({ operationId: 'change-expiry', occurredAtEpochMs: 8,
    itemId: 'item', lotId: 'lot', reason: 'Check label', lot: { expiresAtEpochMs: 600 } });
  expect(raced).toBe(true);
  expect(result.event.correctionReplacement?.lotDefinitions?.[0]?.expiresAtEpochMs).toBe(600);
});

it.each([false, true])('keeps a failed definition lookup when rereading the head also fails (%s)', async headFails => {
  const { port } = shortPagePort();
  const namespaceId = 'lookup-failure-' + headFails;
  await compactInventoryFixture(namespaceId, port);
  const lookup = new Error('definition read failed');
  let failed = false;
  /** Fail only definition rows; the published head stays readable until then. */
  const readMany: typeof port.readMany = async (family, ids) => {
    const rows = await port.readMany(family, ids);
    if (rows.some(row => row?.recordKind === InventoryOnceStateRecordKind.CatalogRecord)) { failed = true; throw lookup; }
    return rows;
  };
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port, readMany,
    /** A later head failure must not hide the definition failure. */
    async read(family, id) {
      if (failed && headFails && family === INVENTORY_ONCE_HEAD_CLASS) throw new Error('head read failed');
      const [row] = await readMany(family, [id]);
      return row;
    },
  } });
  await expect(createInventoryOnce({ storage, clock: clockAt(30) }).catalog.activeItem('item')).rejects.toBe(lookup);
  expect(failed).toBe(true);
});

it('removes a lot definition without reading unrelated stock', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'unrelated-lot-stock';
  const { storage } = await compactInventoryFixture(namespaceId, port);
  const clock = clockAt(30);
  const writer = createInventoryOnce({ storage, clock });
  await writer.stock.receive({ operationId: 'unrelated', occurredAtEpochMs: 3,
    to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('1', 'piece') });
  const defined = await writer.lots.define({ operationId: 'lot', occurredAtEpochMs: 4, itemId: 'item', lotId: 'wrong',
    lot: { manufacturedAtEpochMs: 1 } });
  /** Position rows returned by every kind of document read. */
  let positions = 0;
  const note = (rows: readonly (InventoryOnceAtomicDocument | undefined)[]): void => {
    for (const row of rows) if (row?.recordKind === InventoryOnceStateRecordKind.Position) positions++;
  };
  const inventory = createInventoryOnce({ clock, storage: createAtomicDocumentInventoryOnceDurableStorage({ namespaceId, documents: {
    ...port,
    /** Observe exact reads. */
    async read(family, id) { const row = await port.read(family, id); note([row]); return row; },
    /** Observe batched reads. */
    async readMany(family, ids) { const rows = await port.readMany(family, ids); note(rows); return rows; },
    /** Observe indexed pages. */
    async readStateRecords(query) { const rows = await port.readStateRecords(query); note(rows); return rows; },
  } }) });
  const correction = await inventory.stock.correct({ operationId: 'remove-lot', occurredAtEpochMs: 5, correctsEventId: defined.event.eventId,
    reason: 'Entered against the wrong item.', replaceWith: plans => plans.omit() });
  expect(correction.event.lotDefinitions).toEqual([]);
  expect(positions).toBe(0);
  // The same observer does see stock when a caller asks for it.
  expect(await inventory.read.positions({ itemId: 'item' })).toHaveLength(1);
  expect(positions).toBeGreaterThan(0);
});

it('replays a command retained only by an event in the configured initial world', async () => {
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'item', revisionId: 'item-v1', unit: 'piece' })],
    activeItemRevisionIds: { item: 'item-v1' },
  });
  const clock = clockAt(30);
  const command = { operationId: 'seeded', occurredAtEpochMs: 1,
    to: { itemId: 'item', placementNodeId: 'source' }, amount: stockAmount('2', 'piece') };
  const seed = createTestInventory(undefined, catalog);
  const original = await seed.stock.receive(command);
  const { port } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'seeded-replay',
    initialWorld: await seed.read.world() });

  expect(await storage.readOperation(command.operationId)).toMatchObject({
    state: 'completed', receipt: original.receipt,
  });
  await expect(createInventoryOnce({ storage, catalog, clock }).stock.receive(command))
    .resolves.toMatchObject({ replayed: true, receipt: original.receipt });
  await expect(createInventoryOnce({ storage, catalog, clock }).stock.receive({ ...command, amount: stockAmount('3', 'piece') }))
    .rejects.toThrow('changed intent');
});

it('keeps replay evidence on natively committed events so a reseeded world still replays them', async () => {
  const clock = clockAt(30);
  const { port } = shortPagePort();
  const { catalog } = await compactInventoryFixture('native-replay-source', port);
  const source = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'native-replay-source', documents: port });
  const inventory = createInventoryOnce({ storage: source, catalog, clock });
  const position = { itemId: 'item', placementNodeId: 'source' };
  const receive = { operationId: 'receive', occurredAtEpochMs: 4, to: position, amount: stockAmount('3', 'piece') };
  const original = await inventory.stock.receive(receive);
  await inventory.placement.define({ operationId: 'parcel', occurredAtEpochMs: 5, nodeId: 'parcel',
    placementNode: { acceptsPlacement: true } });
  const move = { operationId: 'shelve', occurredAtEpochMs: 6, nodeId: 'parcel', into: 'source' };
  const moved = await inventory.placement.move(move);

  const world = await inventory.read.world();
  for (const event of Object.values(world.projection.events))
    expect(event.operationReplay, event.operationId).toBeDefined();
  const reseeded = createInventoryOnce({ catalog, clock, storage: createAtomicDocumentInventoryOnceDurableStorage({
    namespaceId: 'native-replay-target', documents: shortPagePort().port, initialWorld: world }) });
  await expect(reseeded.stock.receive(receive)).resolves.toMatchObject({ replayed: true, receipt: original.receipt });
  await expect(reseeded.placement.move(move)).resolves.toMatchObject({ replayed: true, receipt: moved.receipt });
});

/** Reject snapshot reads during eventless publication, repair and replay. */
function rejectWorldRead(row: InventoryOnceAtomicDocument | undefined) {
  if (row?.kind === 'published-world-v1') throw new Error('eventless work loaded a world');
}

it.each(['with an event projector', 'with only a world projector'])(
  'publishes eventless work %s from indexed rows at any journal length when facts follow events',
  async (mode) => {
    /** Run the same eventless commands after the given amount of unrelated history; return their read counts. */
    const run = async (unrelatedReceipts: number) => {
      const { port } = shortPagePort();
      const namespaceId = 'events-only-facts';
      /** On only while eventless commands and their replays run. */
      let guarded = false;
      /** Rows and index pages requested by the current guarded command. */
      let reads = 0;
      /** Refuse whole-world snapshots and count every row the guarded commands ask the database for. */
      const observed: InventoryOnceAtomicDocumentPort = {
        ...port,
        /** Count one exact lookup and reject a snapshot row. */
        read: async (family, id) => {
          const row = await port.read(family, id);
          if (guarded) {
            reads++;
            rejectWorldRead(row);
          }
          return row;
        },
        /** Count every requested id and reject snapshot rows. */
        readMany: async (family, ids) => {
          if (guarded) reads += ids.length;
          const rows = await port.readMany(family, ids);
          if (guarded) rows.forEach(rejectWorldRead);
          return rows;
        },
        /** Count one journal index page. */
        readJournalPostings: async (query) => {
          if (guarded) reads++;
          return port.readJournalPostings(query);
        },
        /** Count one current-row index page. */
        readStateRecords: async (query) => {
          if (guarded) reads++;
          return port.readStateRecords(query);
        },
        /** Refuse to persist a new snapshot. */
        create: async (family, id, row) => {
          if (guarded && row.kind === 'published-world-v1') throw new Error('eventless work wrote a world');
          return port.create(family, id, row);
        },
      };
      const catalog = defineInventoryCatalog({
        itemRevisions: ['supply', 'unrelated'].map(itemId => defineScalarInventoryItem({ itemId, revisionId: itemId + '-v1', unit: 'piece' })),
        activeItemRevisionIds: { supply: 'supply-v1', unrelated: 'unrelated-v1' },
      });
      /** Advance the count by the one event being published. */
      const advanceCount: NonNullable<InventoryOnceDocumentExtension['projectEvent']> = async (_event, _roots, facts) => {
        const published = await facts.value<number>('event-count', 'all');
        if (published === undefined) throw new Error('event count row is missing');
        return [inventoryOnceStateFact('event-count', 'all', published + 1)];
      };
      /** The only host fact is the number of journal events, so only an event can change it. */
      const extension: InventoryOnceDocumentExtension = {
        /** The single host row kind. */
        factKinds: ['event-count'],
        /** Count and catalogue work without an event cannot change the count. */
        factsChangeOnlyWithEvents: true,
        /** Rebuild the count from a whole world. */
        projectWorld: world =>
          [inventoryOnceStateFact('event-count', 'all', Object.keys(world.projection.events).length)],
        ...(mode === 'with only a world projector' ? {} : { projectEvent: advanceCount }),
      };
      /** Open a cold or warm adapter over the same rows. */
      const open = () => createAtomicDocumentInventoryOnceDurableStorage({ documents: observed, namespaceId, extension });
      const storage = open();
      const inventory = createInventoryOnce({ storage, catalog, clock: { nowEpochMs: () => 100 } });
      await inventory.stock.receive({ operationId: 'stock', occurredAtEpochMs: 1,
        to: { itemId: 'supply', placementNodeId: 'store' }, amount: stockAmount('5', 'piece') });
      for (let index = 0; index < unrelatedReceipts; index++)
        await inventory.stock.receive({ operationId: 'unrelated-' + index, occurredAtEpochMs: 2,
          to: { itemId: 'unrelated', placementNodeId: 'elsewhere' }, amount: stockAmount('1', 'piece') });
      const selector = { itemId: 'supply', withinPlacementNodeIds: ['store'] };
      const count = { operationId: 'count-start', countId: 'count', startedAtEpochMs: 3, selector };
      const position = (await inventory.read.positions({ itemId: 'supply' }))[0]!;
      const extend = { operationId: 'unchanged-catalog', occurredAtEpochMs: 4, extension: {
        itemRevisions: [...Object.values(catalog.itemRevisions)],
        activeItemRevisionIds: { supply: 'supply-v1' },
      } };
      /** The same eventless commands, run first to publish and then to replay. */
      const commands = (client: typeof inventory) => [
        () => client.counts.replaceAbsolute({ operationId: 'immediate', countId: 'immediate', occurredAtEpochMs: 3,
          selector: { itemId: 'supply', placementNodeIds: ['store'] }, observedMeasurements: position.measurements }),
        () => client.counts.start(count),
        () => client.counts.observe({ operationId: 'count-observe', countId: 'count', observedAtEpochMs: 4,
          observations: [{ position: position.key, measurements: position.measurements }] }),
        () => client.counts.reconcile({ operationId: 'count-reconcile', countId: 'count', completedAtEpochMs: 5 }),
        () => client.counts.start({ ...count, operationId: 'second-start', countId: 'second' }),
        () => client.counts.abandon({ operationId: 'count-abandon', countId: 'second', occurredAtEpochMs: 5, reason: 'Not needed.' }),
        () => client.reservations.reserve({ operationId: 'reserve', reservationId: 'hold', itemRevisionId: 'supply-v1',
          selector: { itemId: 'supply' }, requested: parseQuantity('1', 'piece'), createdAtEpochMs: 6 }),
        () => client.reservations.release({ operationId: 'release', reservationId: 'hold', occurredAtEpochMs: 7 }),
        () => client.catalog.extend(extend),
      ];
      const facts = new InventoryOnceIndexedState(port, namespaceId);
      const events = unrelatedReceipts + 1;
      const perCommand: number[] = [];
      guarded = true;
      for (const command of commands(inventory)) {
        reads = 0;
        expect(await command()).toMatchObject({ replayed: false });
        perCommand.push(reads);
        expect(await facts.value('event-count', 'all')).toBe(events);
      }
      const head = await storage.readSegmentedStockHead();
      expect(head.recordSequence).toBe(events);
      // A cold adapter returns the retained receipts without publishing or loading anything.
      const cold = createInventoryOnce({ storage: open(), catalog, clock: { nowEpochMs: () => 200 } });
      for (const command of commands(cold)) {
        reads = 0;
        expect(await command()).toMatchObject({ replayed: true });
        perCommand.push(reads);
      }
      expect(await storage.readSegmentedStockHead()).toEqual(head);
      // The retained lifecycle deltas also materialize into the same terminal states.
      guarded = false;
      const world = await cold.read.world();
      expect(world.counts.counts.count).toMatchObject({ status: InventoryCountStatus.Completed });
      expect(world.counts.counts.second).toMatchObject({ status: InventoryCountStatus.Abandoned });
      expect(world.reservations.reservations.hold).toMatchObject({ status: InventoryReservationStatus.Released });
      // Replay retains each lifecycle operation beside the row it changed.
      expect(Object.keys(world.counts.operations).sort()).toEqual(
        ['count-abandon', 'count-observe', 'count-reconcile', 'count-start', 'immediate', 'second-start']);
      expect(Object.keys(world.reservations.operations).sort()).toEqual(['release', 'reserve']);
      return perCommand;
    };
    const short = await run(8);
    // A flat slope alone missed three publications and repeated stage reads on a single command.
    // Count each requested batch slot, including absent rows. Keep the limit per command.
    expect(short[0]).toBeLessThanOrEqual(20);
    expect(short[1]).toBeLessThanOrEqual(18);
    expect(short[2]).toBeLessThanOrEqual(16);
    expect(short[3]).toBeLessThanOrEqual(20);
    expect(short[8]).toBeLessThanOrEqual(17);
    expect(await run(64)).toEqual(short);
    expect(await run(256)).toEqual(short);
  },
  60_000,
);

it('repairs an interrupted eventless publication from indexed rows and replays its receipt', async () => {
  const { port } = shortPagePort();
  const namespaceId = 'events-only-repair';
  /** On from the interrupted publication through its cold retry. */
  let guarded = false;
  /** Armed once to fail the first write of the current count row. */
  let interrupt = false;
  /** Lose the first current-row write after the count head is published, and refuse world snapshots. */
  const observed: InventoryOnceAtomicDocumentPort = {
    ...port,
    /** Reject a snapshot row. */
    read: async (family, id) => {
      const row = await port.read(family, id);
      if (guarded) rejectWorldRead(row);
      return row;
    },
    /** Reject snapshot rows. */
    readMany: async (family, ids) => {
      const rows = await port.readMany(family, ids);
      if (guarded) rows.forEach(rejectWorldRead);
      return rows;
    },
    /** Fail the armed count row write once. */
    create: async (family, id, row) => {
      if (interrupt && row.recordKind === InventoryOnceStateRecordKind.Count) {
        interrupt = false;
        throw new Error('lost count row');
      }
      return port.create(family, id, row);
    },
  };
  const catalog = defineInventoryCatalog({
    itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
    activeItemRevisionIds: { supply: 'v1' },
  });
  const extension: InventoryOnceDocumentExtension = {
    /** The single host row kind. */
    factKinds: ['host-kind'],
    /** The fixed value cannot change without an event. */
    factsChangeOnlyWithEvents: true,
    /** Publish a constant row that repair must keep. */
    projectWorld: () => [inventoryOnceStateFact('host-kind', 'all', 'events')],
  };
  /** Open a client with a cold adapter over the same rows. */
  const open = () => createInventoryOnce({ catalog, clock: { nowEpochMs: () => 100 },
    storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: observed, namespaceId, extension }) });
  const inventory = open();
  // With only a world projector the receipt itself needs a world, so interruption starts afterwards.
  await inventory.stock.receive({ operationId: 'stock', occurredAtEpochMs: 1,
    to: { itemId: 'supply', placementNodeId: 'store' }, amount: stockAmount('5', 'piece') });
  const start = { operationId: 'start', countId: 'count', startedAtEpochMs: 2,
    selector: { itemId: 'supply', withinPlacementNodeIds: ['store'] } };
  // Keep guarding the cold retry after the one-shot failure fires.
  guarded = true;
  interrupt = true;
  await expect(inventory.counts.start(start)).rejects.toThrow('lost count row');
  const cold = open();
  expect(await cold.counts.start(start)).toMatchObject({ replayed: true, count: { countId: 'count' } });
  const facts = new InventoryOnceIndexedState(port, namespaceId);
  expect(await facts.value(InventoryOnceStateRecordKind.Count, 'count')).toMatchObject({ countId: 'count' });
  expect(await facts.value('host-kind', 'all')).toBe('events');
});

it.each(['with no extension', 'with an opted-in world projector'])(
  'materializes a reservation narrowed to a descendant location %s, after that location moves away',
  async (mode) => {
    const { port } = shortPagePort();
    const namespaceId = 'narrowed-replay';
    const catalog = defineInventoryCatalog({
      itemRevisions: [defineScalarInventoryItem({ itemId: 'supply', revisionId: 'v1', unit: 'piece' })],
      activeItemRevisionIds: { supply: 'v1' },
    });
    const extension: InventoryOnceDocumentExtension | undefined = mode === 'with no extension' ? undefined : {
      /** The single host row kind. */
      factKinds: ['host-kind'],
      /** The fixed value cannot change without an event. */
      factsChangeOnlyWithEvents: true,
      /** Publish a constant row. */
      projectWorld: () => [inventoryOnceStateFact('host-kind', 'all', 'events')],
    };
    /** Open a client with a cold adapter over the same rows. */
    const open = () => createInventoryOnce({ catalog, clock: { nowEpochMs: () => 100 },
      storage: createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId,
        ...(extension ? { extension } : {}) }) });
    const inventory = open();
    await inventory.placement.define({ operationId: 'define-shelf', occurredAtEpochMs: 1, nodeId: 'shelf',
      placementNode: { acceptsPlacement: true } });
    await inventory.placement.move({ operationId: 'shelve', occurredAtEpochMs: 2, nodeId: 'shelf', into: 'store' });
    await inventory.stock.receive({ operationId: 'stock', occurredAtEpochMs: 3,
      to: { itemId: 'supply', placementNodeId: 'shelf' }, amount: stockAmount('5', 'piece') });
    await inventory.reservations.reserve({ operationId: 'reserve', reservationId: 'hold', itemRevisionId: 'v1',
      selector: { itemId: 'supply', withinPlacementNodeIds: ['store'] }, requested: parseQuantity('1', 'piece'),
      createdAtEpochMs: 4 });
    await inventory.reservations.refine({ operationId: 'refine', reservationId: 'hold', occurredAtEpochMs: 5,
      selector: { itemId: 'supply', placementNodeIds: ['shelf'] } });
    // Containment held when the refinement was accepted, not in the final topology.
    await inventory.placement.move({ operationId: 'unshelve', occurredAtEpochMs: 6, nodeId: 'shelf', into: 'yard' });
    await open().read.withRevision(async reports => {
      expect(await reports.placementChildren('store')).toEqual([]);
      expect(await reports.placementChildren('yard')).toEqual(['shelf']);
      expect(await reports.placementAncestry('shelf')).toEqual(['shelf', 'yard']);
      expect((await reports.placementNode('shelf'))?.definition.nodeId).toBe('shelf');
      expect(await reports.placementNode('unknown')).toBeUndefined();
    });
    const world = await open().read.world();
    expect(world.reservations.reservations.hold!.selector.placementNodeIds).toEqual(['shelf']);
  },
);

it('clears selected dimensions without loading a world or rewriting a completed retry', async () => {
  const { port, rows } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'clear' });
  const inventory = createTestInventory(storage);
  const full = vi.spyOn(storage, 'readWorld');
  const amount = stockAmount('5', 'piece');
  const to = loosePosition('store', {
    ownerId: 'owner', custodianId: 'custodian', dispositionAuthorityId: 'authority',
    statusId: 'quarantine', qualifiedDimensions: [{ dimensionId: 'grade', valueId: 'A' }],
  });
  await inventory.stock.receive({ operationId: 'seed', occurredAtEpochMs: time0, to, amount });
  const common = { amount, occurredAtEpochMs: time1 };
  await inventory.stock.clearOwner({ ...common, operationId: 'owner', from: to });
  const { ownerId, ...unowned } = to;
  await inventory.stock.clearCustodian({ ...common, operationId: 'custody', from: unowned });
  const { custodianId, ...released } = unowned;
  await inventory.stock.clearDispositionAuthority({ ...common, operationId: 'authority', from: released });
  const { dispositionAuthorityId, ...held } = released;
  await inventory.stock.clearStatus({ ...common, operationId: 'status', from: held });
  const { statusId, ...from } = held;
  const command = { ...common, operationId: 'grade', dimensionId: 'grade', from };
  const first = await inventory.stock.clearQualifiedDimension(command);
  const insert = vi.spyOn(port, 'create');
  const update = vi.spyOn(port, 'compareAndSet');
  expect(await inventory.stock.clearQualifiedDimension(command)).toEqual({ ...first, replayed: true });
  expect(insert).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(full).not.toHaveBeenCalled();
  for (const row of rows.values()) {
    if (row.recordKind !== 'position') continue;
    expect(row).not.toHaveProperty('positionId');
    expect(row).not.toHaveProperty('activeFrom');
    expect(row).not.toHaveProperty('activeThrough');
  }
});

it('replans an absolute count when its captured catalogue reader reports a peer publication', async () => {
  const { port } = shortPagePort();
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'count-catalogue-race' });
  const inventory = createTestInventory(storage);
  await inventory.stock.receive({ operationId: 'seed', occurredAtEpochMs: time0, to: loosePosition('store'),
    amount: stockAmount('5', 'piece') });
  const other = defineScalarInventoryItem({ itemId: 'other', revisionId: 'other-v1', unit: 'piece' });
  let attempts = 0;
  const readOperation = storage.readOperation.bind(storage);
  vi.spyOn(storage, 'readOperation').mockImplementation(/** Observe each captured count attempt. */ async (operationId, capture) => {
    const retained = await readOperation(operationId, capture);
    if (operationId !== 'recount' || !capture?.snapshot || ++attempts > 1) return retained;
    const { catalogRoot } = await capture.snapshot.readSegmentedStockHead();
    vi.spyOn(capture.snapshot, 'readInventoryCatalogRecords').mockImplementationOnce(
      /** Publish another catalogue, then refuse the retired root as the reader contract requires. */ async () => {
        await createTestInventory(createAtomicDocumentInventoryOnceDurableStorage({ documents: port, namespaceId: 'count-catalogue-race' }))
          .catalog.extend({ operationId: 'peer-catalogue', occurredAtEpochMs: time1,
            extension: { itemRevisions: [other], activeItemRevisionIds: { other: other.revisionId } } });
        throw new InventoryCatalogRevisionConflictError(catalogRoot, (await storage.readSegmentedStockHead()).catalogRoot);
      });
    return retained;
  });
  const result = await inventory.counts.replaceAbsolute({ operationId: 'recount', countId: 'recount', occurredAtEpochMs: time1,
    selector: { itemId: 'item-a', placementNodeIds: ['store'] },
    observedMeasurements: { primary: { axisId: 'pieces', quantity: parseQuantity('3', 'piece') }, independent: [] } });
  expect(attempts).toBe(2);
  expect(result.replayed).toBe(false);
  expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity('-2', 'piece'));
});
