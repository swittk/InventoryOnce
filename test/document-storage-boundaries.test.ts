import { expect, it } from 'vitest';
import { createInventoryOnce, defineInventoryCatalog, defineScalarInventoryItem, InventoryDeficitPolicy, stockAmount } from '../src/index.js';
import { createInventoryReceiptEvent } from '../src/kernel.js';
import { INVENTORY_ONCE_HEAD_CLASS, INVENTORY_ONCE_WORLD_DELTA_FAMILY } from '../src/document-storage-api.js';
import { inventoryOnceDurableObjectId } from '../src/document-storage/immutable-blob-store.js';
import { InventoryStorageWriteStage } from '../src/storage.js';
import {
  createAtomicDocumentInventoryOnceDurableStorage,
  createInventoryOnceImmutableBlobStore,
  InventoryOnceHistoryKind,
  InventoryOncePublicationDocuments,
  emptyInventoryOnceStateRoots,
  InventoryOnceAtomicCreateResult,
  InventoryOnceIndexedState,
  inventoryOncePlacementFact,
  inventoryOnceStateFact,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicDocumentPort,
} from '../src/document-storage-api.js';
import { InventoryOnceIndexedReaders } from '../src/document-storage/indexed-state-readers.js';
import { withInventoryReadSnapshot } from '../src/document-storage/read-snapshot.js';

function shortPagePort() {
  const rows = new Map<string, InventoryOnceAtomicDocument>();
  const fail = { compactOnce: false };
  const port: InventoryOnceAtomicDocumentPort = {
    ensureClass: async () => {},
    read: async (family, id) => rows.get(JSON.stringify([family, id])),
    readMany: async (family, ids) => ids.map(id => rows.get(JSON.stringify([family, id]))),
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
    readStateRecords: async (input) => {
      const selected = [];
      for (const row of rows.values()) {
        if (row.namespaceId !== input.namespaceId || row.recordKind !== input.recordKind ||
            row.present !== true || typeof row.recordKey !== 'string' ||
            input.afterKey !== undefined && row.recordKey <= input.afterKey ||
            input.parentNodeId !== undefined && input.parentNodeId !== row.parentNodeId ||
            input.placementNodeIds && !input.placementNodeIds.includes(String(row.placementNodeId)) ||
            input.itemId !== undefined && input.itemId !== row.itemId) continue;
        selected.push(row);
      }
      selected.sort((a, b) => String(a.recordKey).localeCompare(String(b.recordKey)));
      return selected.slice(0, Math.min(1, input.limit));
    },
    create: async (family, id, row) => {
      const key = JSON.stringify([family, id]);
      if (rows.has(key)) return InventoryOnceAtomicCreateResult.Existing;
      rows.set(key, { ...row });
      return InventoryOnceAtomicCreateResult.Created;
    },
    compareAndSet: async (family, id, expected, replacement) => {
      const key = JSON.stringify([family, id]);
      const old = rows.get(key);
      if (!old) return false;
      for (const [field, value] of Object.entries(expected)) if (old[field] !== value) return false;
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
  const storage = createAtomicDocumentInventoryOnceDurableStorage({
    documents: port, namespaceId: 'extension', extension: {
      factKinds: ['host-kind'],
      projectWorld() { return [inventoryOnceStateFact(this.factKinds[0]!, 'configuration', { enabled: true })]; },
    },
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
  const { rows, port, fail } = shortPagePort();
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
  const id = 'legacy-inflight';
  const base = (await fast.readSegmentedStockHead()).worldRevision;
  const older = createInventoryReceiptEvent({ ...command, operationId: id, occurredAtEpochMs: 5 });
  await expect(interrupted.commitSegmentedStockEvent({ ...draft, operationId: id, intentFingerprint: 'legacy-intent',
    event: older, recordedAtEpochMs: 25 })).rejects.toThrow('paused after staging');
  // A deployed version of this writer used the same frozen plan and scalar row,
  // but its public pointer would use the earlier shared row address.
  const stagedRow = [...rows].find(([key, row]) => JSON.parse(key)[0] === INVENTORY_ONCE_WORLD_DELTA_FAMILY && row.operationId === id);
  expect(stagedRow).toBeDefined();
  if (!stagedRow) throw new Error('No staged row');
  const oldId = inventoryOnceDurableObjectId(JSON.stringify(['inventoryonce:world-delta:v1', namespaceId, base, id]));
  rows.set(JSON.stringify([INVENTORY_ONCE_WORLD_DELTA_FAMILY, oldId]), stagedRow[1]);
  rows.delete(stagedRow[0]);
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
