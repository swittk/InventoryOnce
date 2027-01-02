import { describe, expect, it, vi } from 'vitest';
import { defineScalarInventoryItem, ensureInventoryScalarCatalogRevision, InventoryAllocationMethod, InventoryTraceabilityNodeKind, InventoryDeficitPolicy, inventoryStockSelector, parseQuantity, stockAmount, type InventoryOnce } from '../src/index.js';
import { createAtomicDocumentInventoryOnceDurableStorage, type InventoryOnceAtomicDocument, type InventoryOnceAtomicDocumentPort } from '../src/document-storage-api.js';
import { InMemoryInventoryDurableStorage, InventoryDurableOperationState } from '../src/storage-api.js';
import { inventoryStockPositionIdentity } from '../src/kernel.js';
import { canonicalForwardingStorage, clockAt, createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2 } from './test-fixtures.js';

/** Machine-audited trace for commands bound to one reviewed revision. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = ['TRACE-REVIEWED-REVISION-FENCE'] as const;

/** Conditional writes that can stop one adapter without touching the durable rows. */
type DocumentWrites = Pick<InventoryOnceAtomicDocumentPort, 'create' | 'compareAndSet'>;

/** Small exact document store shared by independent adapters. */
function documentStore() {
  /** Rows by family, then deterministic id. */
  const families = new Map<string, Map<string, InventoryOnceAtomicDocument>>();
  /** Open one family on first use. */
  const family = (name: string) => {
    let rows = families.get(name);
    if (!rows) families.set(name, rows = new Map());
    return rows;
  };
  const documents: InventoryOnceAtomicDocumentPort = {
    /** Maps need no physical schema. */
    ensureClass: async () => {},
    /** Read one exact row. */
    read: async (name, id) => family(name).get(id),
    /** Keep requested order and missing slots. */
    readMany: async (name, ids) => ids.map(/** Read one requested slot. */ id => family(name).get(id)),
    /** Select postings in their durable sequence order. */
    readJournalPostings: async query => [...family('journal-posting').values()]
      .filter(/** Apply the exact key and window. */ row => query.resourceKeys.includes(String(row.resourceKey)) &&
        Number(row.recordSequence) >= query.from && Number(row.recordSequence) <= query.through)
      .sort(/** Follow the requested direction. */ (a, b) => query.direction * (Number(a.recordSequence) - Number(b.recordSequence)))
      .slice(0, query.limit),
    /** Return a superset of live rows in key order; callers verify their own selection. */
    readStateRecords: async query => [...family('state').values()]
      .filter(/** Apply the filters these commands use. */ row => row.recordKind === query.recordKind && row.present === true &&
        (query.afterKey === undefined || String(row.recordKey) > query.afterKey) &&
        (query.beforeKey === undefined || String(row.recordKey) < query.beforeKey) &&
        (query.serialIds === undefined || query.serialIds.includes(String(row.serialId))) &&
        (query.itemIds === undefined || query.itemIds.includes(String(row.itemId))) &&
        (query.itemId === undefined || row.itemId === query.itemId) &&
        (query.itemRevisionIds === undefined || query.itemRevisionIds.includes(String(row.itemRevisionId))) &&
        (query.placementNodeIds === undefined || query.placementNodeIds.includes(String(row.placementNodeId))) &&
        (query.parentNodeId === undefined || row.parentNodeId === query.parentNodeId) &&
        (query.positionIds === undefined || query.positionIds.includes(String(row.positionId))) &&
        (query.lotIdentities === undefined || query.lotIdentities.includes(String(row.lotIdentity))))
      .sort(/** Use stable key order. */ (a, b) => String(a.recordKey) < String(b.recordKey) ? -1 : 1)
      .slice(0, query.limit),
    /** Insert only an absent row. */
    create: async (name, id, row) => {
      if (family(name).has(id)) return 'existing';
      family(name).set(id, row);
      return 'created';
    },
    /** Change a row only when every expected column still matches. */
    compareAndSet: async (name, id, expected, replacement) => {
      const row = family(name).get(id);
      if (!row || Object.entries(expected).some(/** Find one changed column. */ ([key, value]) => row[key] !== value)) return false;
      family(name).set(id, { ...row, ...replacement });
      return true;
    },
  };
  /** Open a new process over the same rows. */
  const open = (writes: Partial<InventoryOnceAtomicDocumentPort> = {}) => {
    const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'bodies', documents: { ...documents, ...writes } });
    return { storage, inventory: createTestInventory(storage, createTabletCatalog(), clockAt(time2), InventoryDeficitPolicy.Record) };
  };
  return { documents, family, families, open };
}

/** Stop at one numbered write, either before it happens or just after it is stored. Writes already sent beside it may still land. */
function stopAt(documents: DocumentWrites, stop: number, after: boolean, besideLand = false) {
  /** Writes attempted by this process. */
  let attempted = 0;
  /** Count one write around its durable effect. */
  async function write<T>(apply: () => Promise<T>): Promise<T> {
    attempted += 1;
    const selected = besideLand ? attempted === stop : attempted >= stop;
    if (selected && !after) throw new Error('process stopped');
    const result = await apply();
    if (selected) throw new Error('process stopped');
    return result;
  }
  /** Conditional writes of the stopped process. */
  const writes: DocumentWrites = {
    /** Store the selected row. */
    create: (...input) => write(/** Apply this create. */ () => documents.create(...input)),
    /** Change the selected row. */
    compareAndSet: (...input) => write(/** Apply this change. */ () => documents.compareAndSet(...input)),
  };
  return {
    /** Whether the command reached the selected write. */
    reached: () => attempted >= stop,
    writes,
  };
}

/** Count the ten pieces already on the shelf. */
const count = (inventory: InventoryOnce, operationId: string, pieces: string) => inventory.counts.replaceAbsolute({
  countId: operationId + ':count', operationId, itemRevisionId: 'item-a-v2', occurredAtEpochMs: time1, reason: 'Shelf count',
  selector: inventoryStockSelector('item-a', { placementNodeIds: ['shelf'] }),
  observedMeasurements: { primary: { axisId: 'pieces', quantity: parseQuantity(pieces, 'piece') }, independent: [] },
});

/** Ordinary commands covering event-only, lifecycle-only and combined publications. The matching count runs before the shelf changes. */
const commands: Readonly<Record<string, (inventory: InventoryOnce, operationId: string) => Promise<unknown>>> = {
  'matching count': (inventory, operationId) => count(inventory, operationId, '10'),
  receipt: (inventory, operationId) => inventory.stock.receive({
    operationId, occurredAtEpochMs: time1, to: loosePosition('shelf'), amount: stockAmount('3', 'piece'),
  }),
  'adjusting count': (inventory, operationId) => count(inventory, operationId, '8'),
  reservation: (inventory, operationId) => inventory.reservations.reserve({
    operationId, reservationId: operationId + ':claim', itemRevisionId: 'item-a-v2', createdAtEpochMs: time2,
    selector: inventoryStockSelector('item-a', { placementNodeIds: ['shelf'] }), requested: parseQuantity('2', 'piece'),
  }),
};

/** Start with ten pieces on one shelf. */
const stockShelf = (inventory: InventoryOnce) => inventory.stock.receive({
  operationId: 'opening', occurredAtEpochMs: time0, to: loosePosition('shelf'), amount: stockAmount('10', 'piece'),
});

it('shares dependency pages only at the same published journal prefix', async () => {
  const store = documentStore();
  const writer = store.open().inventory;
  await stockShelf(writer);
  const reads = vi.spyOn(store.documents, 'readJournalPostings');
  const { storage } = store.open();
  const query = { resourceKeys: ['item:item-a'], limit: 8 };
  const first = await storage.queryInventoryEventsByResourceKeys(query);
  expect(first.events).toHaveLength(1);
  reads.mockClear();
  expect(await storage.queryInventoryEventsByResourceKeys(query)).toEqual(first);
  expect(reads).not.toHaveBeenCalled();
  await writer.stock.receive({ operationId: 'additional', occurredAtEpochMs: time1,
    to: loosePosition('shelf'), amount: stockAmount('1', 'piece') });
  expect((await storage.queryInventoryEventsByResourceKeys(query)).events).toHaveLength(2);
  expect(reads).toHaveBeenCalled();
});

it('posts an ordinary receipt once under every key that selects it', async () => {
  const store = documentStore();
  await stockShelf(store.open().inventory);
  const event = Object.values((await store.open().storage.readWorld()).projection.events)[0]!;
  const position = inventoryStockPositionIdentity(event.stockEffects[0]!.position);
  const day = Math.floor(time0 / 86_400_000);
  expect([...store.family('journal-posting').values()].map(/** Read the indexed key. */ row => row.resourceKey).sort()).toEqual([
    'event:' + event.eventId, 'identity:event:' + event.eventId, 'identity:operation:opening', 'filter:kind:receipt',
    'item:item-a', 'revision:item-a-v2', 'position:r:' + position,
    'placement:shelf', 'dep:placement-contents:shelf', 'dep:pool:["item-a-v2","shelf",null]',
    'occurred-day:' + day, 'occurred-block:' + Math.floor(day / 1024),
    'recorded-day:' + Math.floor(time2 / 86_400_000), 'recorded-block:' + Math.floor(time2 / 86_400_000 / 1024),
  ].sort());
});

it('stores each event body once and publishes ordinary counts without a staged plan', async () => {
  const store = documentStore();
  const { inventory, storage } = store.open();
  await stockShelf(inventory);
  const blobs = store.family('blob').size;
  for (const [name, run] of Object.entries(commands)) await run(inventory, name);
  expect(store.family('blob').size).toBe(blobs);
  const world = await storage.readWorld();
  expect(Object.values(world.projection.events).map(/** Name the commands that moved stock. */ event => event.operationId).sort())
    .toEqual(['adjusting count', 'opening', 'receipt']);
  for (const event of Object.values(world.projection.events)) {
    const holders: string[] = [];
    for (const [name, rows] of store.families) for (const row of rows.values())
      if (Object.values(row).includes(JSON.stringify(event))) holders.push(name);
    expect(holders).toEqual(['journal-event']);
    const operation = await store.open().storage.readOperation(event.operationId);
    expect(operation?.intentFingerprint).toEqual(event.operationReplay?.intentFingerprint);
    for (const row of store.family('history').values()) {
      if (row.entityId !== event.operationId) continue;
      expect(row.intent).toBe('');
      /** Only the stored field names matter here. */
      const receipt: object = JSON.parse(String(row.payload));
      expect(Object.keys(receipt).sort()).toEqual(['eventSha256', 'recordSequence']);
    }
    for (const row of store.family('world-delta').values())
      if (row.operationId === event.operationId) expect(row.intentFingerprint).toBe('');
  }
  for (const name of ['world-delta', 'history']) for (const row of store.family(name).values())
    expect(JSON.stringify(row)).not.toContain('stockEffects');
  expect(await store.open().storage.readWorld()).toEqual(world);
});

describe.each(Object.keys(commands))('interrupted %s', name => {
  it.each([false, true])('recovers one publication from every write (after the write: %s)', async after => {
    for (let stop = 1; ; stop++) {
      const store = documentStore();
      await stockShelf(store.open().inventory);
      const stopped = stopAt(store.documents, stop, after);
      await commands[name]!(store.open(stopped.writes).inventory, 'target').catch(/** Only the selected stop may fail it. */ (error: unknown) => {
        if (!stopped.reached()) throw error;
      });
      const finished = !stopped.reached();
      // Another command takes the next sequence unless the interrupted one had already been published.
      // It also stops, as soon as its head is selected and before it can index its own event.
      await expect(store.open({
        /** Select the peer publication, then lose the process. */
        compareAndSet: async (family, id, expected, replacement) => {
          const changed = await store.documents.compareAndSet(family, id, expected, replacement);
          if (changed && replacement.worldDeltaHeadId !== undefined) throw new Error('process stopped');
          return changed;
        },
      }).inventory.stock.receive({
        operationId: 'peer', occurredAtEpochMs: time1, to: loosePosition('other'), amount: stockAmount('1', 'piece'),
      })).rejects.toThrow('process stopped');
      // A third process stores its event body and stops. The live retry must still publish its own.
      await expect(store.open({
        /** Lose the process before its operation is frozen. */
        create: async (family, id, row) => {
          if (family === 'world-delta') throw new Error('process stopped');
          return store.documents.create(family, id, row);
        },
      }).inventory.stock.receive({
        operationId: 'abandoned', occurredAtEpochMs: time1, to: loosePosition('other'), amount: stockAmount('5', 'piece'),
      })).rejects.toThrow('process stopped');
      await commands[name]!(store.open().inventory, 'target');
      const { storage, inventory } = store.open();
      const world = await storage.readWorld();
      const operation = await storage.readOperation('target');
      expect(operation?.state).toBe(InventoryDurableOperationState.Completed);
      const events = Object.values(world.projection.events);
      expect(events.map(/** Every accepted command has one event at most. */ event => event.operationId).sort())
        .toEqual(name === 'receipt' || name === 'adjusting count' ? ['opening', 'peer', 'target'] : ['opening', 'peer']);
      expect(events.map(/** Sequences stay contiguous. */ event => event.recordSequence).sort())
        .toEqual(events.map(/** Start at one. */ (_event, index) => index + 1));
      // Exact journal reads use the sequence slot, which an unpublished writer may have filled first.
      const indexed = await inventory.read.eventsById(events.map(/** Read every accepted event. */ event => event.eventId));
      expect(indexed).toEqual(new Map(events.map(/** Index the replayed facts alike. */ event => [event.eventId, event])));
      if (operation?.event) expect(world.projection.events[operation.event.eventId]).toEqual(operation.event);
      // The rebuilt world never reads the stored rows that ordinary reads use, so compare them as well.
      const positions = await inventory.read.positions(inventoryStockSelector('item-a'));
      expect(Object.fromEntries(positions.map(/** Key each stored row like the projection. */ row => [inventoryStockPositionIdentity(row.key), row])))
        .toEqual(world.projection.positions);
      if (name.endsWith('count')) {
        expect(world.counts.counts['target:count']?.status).toBe('completed');
        expect(await inventory.read.count('target:count')).toEqual(world.counts.counts['target:count']);
      }
      if (name === 'reservation') {
        expect(world.reservations.reservations['target:claim']).toBeDefined();
        expect(await inventory.read.reservation('target:claim')).toEqual(world.reservations.reservations['target:claim']);
      }
      if (finished) break;
    }
  });
});

it('publishes only at the reviewed revision and replays after it advances', async () => {
  const store = documentStore();
  const { inventory } = store.open();
  await stockShelf(inventory);
  const command = {
    operationId: 'reviewed', occurredAtEpochMs: time1,
    requests: [{ requestId: 'a', selector: inventoryStockSelector('item-a', { placementNodeIds: ['shelf'] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount('1', 'piece') }],
  };
  const quote = await inventory.read.planAllocations(command);
  expect(await inventory.read.operation(command.operationId)).toBeUndefined();
  const reviewed = inventory.atRevision(quote.worldRevision);
  const issued = await reviewed.stock.issueManyByPolicy(command);
  expect(issued.allocations).toEqual(quote.allocations);
  expect(issued.event.stockEffects).toEqual(quote.event.stockEffects);
  const cold = store.open().inventory;
  expect((await cold.atRevision(quote.worldRevision).stock.issueManyByPolicy(command)).replayed).toBe(true);
  await expect(reviewed.stock.issueManyByPolicy({ ...command, operationId: 'stale' })).rejects.toThrow('changed after review');
  expect(await cold.read.operation('stale')).toBeUndefined();
  const head = await cold.read.head();
  expect(head.worldRevision).toBe(quote.worldRevision + 1);
  expect(await cold.transformations.activePage({ catalogRoot: head.catalogRoot, limit: 1 })).toEqual({ definitions: [] });
  expect(await cold.read.countState('absent')).toEqual({});
});

/** Open the same holder scenario through each publication route. */
const quoteStorages = {
  /** Indexed rows in separate documents. */
  document: () => documentStore().open().storage,
  /** Segmented rows in this process. */
  native: () => new InMemoryInventoryDurableStorage(),
  /** One complete world per command. */
  canonical: () => canonicalForwardingStorage(new InMemoryInventoryDurableStorage()),
};

it.each(['document', 'native', 'canonical'] as const)('quotes a holder only when its issue can publish (%s)', async route => {
  const inventory = createTestInventory(quoteStorages[route](), createTabletCatalog(), clockAt(time2), InventoryDeficitPolicy.Record);
  const one = stockAmount('1', 'piece');
  await inventory.stock.receive({ operationId: 'loose', occurredAtEpochMs: time0, to: loosePosition('store'), amount: one });
  await inventory.stock.individualize({ operationId: 'holder', occurredAtEpochMs: time0, from: loosePosition('store'), amount: one,
    serialId: 'CAB', asPlacementNode: { acceptsPlacement: true } });
  await inventory.stock.receive({ operationId: 'contents', occurredAtEpochMs: time1, to: loosePosition('CAB'), amount: one });
  /** Every request takes one piece in FIFO order. */
  const request = { method: InventoryAllocationMethod.Fifo, amount: one };
  /** Issue the serialized holder itself. */
  const holder = { ...request, requestId: 'holder', selector: inventoryStockSelector('item-a', { serialIds: ['CAB'] }) };
  /** Issue the piece stored inside it. */
  const contents = { ...request, requestId: 'contents', selector: inventoryStockSelector('item-a', { placementNodeIds: ['CAB'] }) };

  const occupied = { operationId: 'occupied', occurredAtEpochMs: time1, requests: [holder] };
  await expect(inventory.stock.issueManyByPolicy(occupied)).rejects.toThrow('must be empty');
  await expect(inventory.read.planAllocations(occupied)).rejects.toThrow('must be empty');

  // The order of these requests does not matter: only the finished batch must leave the holder empty.
  const emptied = { operationId: 'emptied', occurredAtEpochMs: time1, requests: [holder, contents] };
  const quote = await inventory.read.planAllocations(emptied);
  const issued = await inventory.stock.issueManyByPolicy(emptied);
  expect(quote.allocations).toEqual(issued.allocations);
  expect(quote.event.stockEffects).toEqual(issued.event.stockEffects);

  const shortage = { operationId: 'shortage', occurredAtEpochMs: time2, requests: [{ ...contents, deficitPosition: loosePosition('CAB') }] };
  await expect(inventory.stock.issueManyByPolicy(shortage)).rejects.toThrow('Retired placement node');
  await expect(inventory.read.planAllocations(shortage)).rejects.toThrow('Retired placement node');
});

it('reports only the newest live add after removing and restoring a lot association', async () => {
  const store = documentStore();
  const { inventory } = store.open();
  await stockShelf(inventory);
  const link = {
    occurredAtEpochMs: time1,
    from: { kind: InventoryTraceabilityNodeKind.Lot, itemId: 'item-a', id: 'lot-1' } as const,
    to: { kind: InventoryTraceabilityNodeKind.External, id: 'supplier' } as const,
  };
  await inventory.traceability.associate({ ...link, operationId: 'add' });
  await inventory.traceability.disassociate({ ...link, operationId: 'remove' });
  expect((await inventory.read.lotAssociations('item-a')).some(row => row.current)).toBe(false);
  await inventory.traceability.associate({ ...link, operationId: 'restore' });
  const rows = await store.open().inventory.read.lotAssociations('item-a');
  expect(rows.map(row => [row.event.operationId, row.current])).toEqual([['restore', true], ['remove', false], ['add', false]]);
});

it('lists lot associations changed by a correction or a late repair', async () => {
  const { inventory } = documentStore().open();
  await stockShelf(inventory);
  /** Link one lot to one outside reference. */
  const link = (id: string) => ({
    occurredAtEpochMs: time1,
    from: { kind: InventoryTraceabilityNodeKind.Lot, itemId: 'item-a', id: 'lot-1' } as const,
    to: { kind: InventoryTraceabilityNodeKind.External, id } as const,
  });
  const added = await inventory.traceability.associate({ ...link('wrong'), operationId: 'add' });
  await inventory.stock.correct({
    operationId: 'fix', occurredAtEpochMs: time1, reason: 'Wrong supplier', correctsEventId: added.receipt.eventId!,
    replaceWith: /** Name the right supplier. */ plans => plans.associate(link('right')),
  });
  await inventory.stock.recordHistorical({
    operationId: 'late', occurredAtEpochMs: time1, reason: 'Found later',
    assertions: [{ assertionId: 'found', assert: /** Record the missing link. */ plans => plans.associate(link('found')) }],
  });
  expect((await inventory.read.lotAssociations('item-a')).map(row => [row.event.operationId, row.change.action, row.change.to.id, row.current])).toEqual([
    ['late', 'add', 'found', true], ['fix', 'invalidate', 'wrong', false], ['fix', 'add', 'right', true], ['add', 'add', 'wrong', false],
  ]);
});

it.each(['document', 'memory'])('moves a placement only at its reviewed revision in %s storage', async kind => {
  const inventory = kind === 'document' ? documentStore().open().inventory
    : createTestInventory(new InMemoryInventoryDurableStorage(), createTabletCatalog(), clockAt(time2));
  await stockShelf(inventory);
  for (const nodeId of ['room', 'box'])
    await inventory.placement.define({ operationId: nodeId, occurredAtEpochMs: time1, nodeId, placementNode: { acceptsPlacement: true } });
  const { worldRevision } = await inventory.read.head();
  const reviewed = inventory.atRevision(worldRevision).placement;
  const move = { operationId: 'move', occurredAtEpochMs: time1, nodeId: 'box', into: 'room' };
  expect((await reviewed.move(move)).receipt.worldRevision).toBe(worldRevision + 1);
  expect((await reviewed.move(move)).replayed).toBe(true);
  await expect(reviewed.unplace({ operationId: 'stale', occurredAtEpochMs: time1, nodeId: 'box' })).rejects.toThrow('changed after review');
  expect((await inventory.read.head()).worldRevision).toBe(worldRevision + 1);
});

it('rejects a stored count that no longer matches its publication digest', async () => {
  const store = documentStore();
  const { inventory } = store.open();
  await stockShelf(inventory);
  await count(inventory, 'counted', '10');
  for (const [id, row] of store.family('world-delta')) if (row.operationId === 'counted')
    store.family('world-delta').set(id, { ...row, stateChangesJson: String(row.stateChangesJson).replaceAll('Shelf count', 'Other count') });
  await expect(store.open().storage.readWorld()).rejects.toThrow('digest mismatch');
});

it('reads the world after a staged publication stops before indexing its event', async () => {
  const store = documentStore();
  await stockShelf(store.open().inventory);
  const documents: InventoryOnceAtomicDocumentPort = {
    ...store.documents,
    /** Lose the process as soon as the staged head is visible. */
    compareAndSet: async (family, id, expected, replacement) => {
      const changed = await store.documents.compareAndSet(family, id, expected, replacement);
      if (changed && replacement.worldPublished === true) throw new Error('process stopped');
      return changed;
    },
  };
  // Any failpoint selects the staged route.
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ namespaceId: 'bodies', documents, failpoint: () => {} });
  await expect(commands.receipt!(createTestInventory(storage, createTabletCatalog(), clockAt(time2)), 'target')).rejects.toThrow('process stopped');
  const world = await store.open().storage.readWorld();
  expect(Object.values(world.projection.events).map(event => event.operationId).sort()).toEqual(['opening', 'target']);
});

it('replays a reviewed command that a peer completes before it begins', async () => {
  const backing = new InMemoryInventoryDurableStorage();
  const options = [createTabletCatalog(), clockAt(time2)] as const;
  const peer = createTestInventory(backing, ...options);
  await stockShelf(peer);
  const { worldRevision } = await peer.read.head();
  const storage = canonicalForwardingStorage(backing);
  /** Publish the same command once the first lookup has missed it. */
  const readWorld = vi.fn(storage.readWorld).mockImplementationOnce(async () => {
    await commands.receipt!(peer, 'target');
    return backing.readWorld();
  });
  const reviewed = createTestInventory({ ...storage, readWorld }, ...options).atRevision(worldRevision);
  expect(await commands.receipt!(reviewed, 'target')).toMatchObject({ replayed: true });
  await expect(commands.receipt!(reviewed, 'other')).rejects.toThrow('changed after review');
  expect((await peer.read.head()).worldRevision).toBe(worldRevision + 1);
});

it.each(['records', 'index'])('reuses a revision that a peer publishes before a scalar declaration reads catalogue %s', async raced => {
  // The peer may lose any one write, so its catalogue can be seen before all of its rows are stored.
  for (let stop = 1, finished = false; !finished; stop++) {
    const store = documentStore();
    await stockShelf(store.open().inventory);
    const stopped = stopAt(store.documents, stop, false, true);
    const { storage: peer } = store.open(stopped.writes);
    /** Set once the late command has proposed its revision, cleared when the peer publishes it first. */
    let proposed = false;
    /** Append the same new physical meaning under separate commands. */
    const append = (storage: typeof peer, operationId: string) => ensureInventoryScalarCatalogRevision({
      storage, itemId: 'item-a', requestedUnit: 'gram', seed: { primaryUnit: 'gram', packageLevels: [] }, allowCreate: true,
      operationId, occurredAtEpochMs: time1,
      /** Both commands name the same retained revision. */
      defineRevision: ({ itemId, primaryUnit }) => {
        proposed = operationId === 'late';
        return { item: defineScalarInventoryItem({ itemId, revisionId: 'item-a-gram', axisId: 'mass', unit: primaryUnit }), packaging: [] };
      },
    });
    /** Let the peer run once, just before the late command reads the selected rows. */
    const race = async (selected: boolean) => {
      if (!proposed || !selected) return;
      await append(peer, 'peer').catch(/** Only the selected stop may fail it. */ (error: unknown) => {
        if (!stopped.reached()) throw error;
      });
      proposed = false;
    };
    const { storage } = store.open({
      /** Exact state rows hold the definitions checked by admission. */
      readMany: async (family, ids) => {
        await race(raced === 'records' && family === 'state');
        return store.documents.readMany(family, ids);
      },
      /** Index pages list the item family. */
      readStateRecords: async query => {
        await race(raced === 'index' && query.recordKind === 'catalog-index');
        return store.documents.readStateRecords(query);
      },
    });
    const late = await append(storage, 'late');
    expect(late.itemRevisionId).toBe('item-a-gram');
    // Exactly one of the two commands publishes the revision.
    const cold = store.open().storage;
    expect(await cold.readOperation('peer') === undefined).toBe(late.published);
    expect(await cold.readOperation('late') === undefined).toBe(!late.published);
    finished = !stopped.reached();
    if (finished) expect(late.published).toBe(false);
  }
});
