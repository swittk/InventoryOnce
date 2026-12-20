import { describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import {
  InventoryOptionalIdentityConstraintKind,
  InventoryReservationOperationKind,
  InventoryReservationStatus,
  quantity,
  type InventoryReservationAllocation,
  type InventoryReservationOperation,
  type InventoryStockPositionKey,
  type InventoryStockSelector,
} from '../src/kernel.js';
import {
  emptyInventoryWorldState,
  inventoryCatalogRootFromSnapshot,
  inventoryReservationIndexClauses,
  inventoryReservationMatchesQuery,
  InventoryReservationQuerySelection,
} from '../src/storage-api.js';
import {
  defineInventoryCatalog,
  defineScalarInventoryItem,
  inventoryCatalogSnapshot,
  type InventoryWorldState,
} from '../src/index.js';
import { InventoryOnceStateRecordKind as Kind } from '../src/document-storage/record-contract.js';
import {
  InventoryOnceAtomicCreateResult,
  type InventoryOnceAtomicDocument,
  type InventoryOnceAtomicDocumentPort,
} from '../src/document-storage/document-port.js';
import {
  emptyInventoryOnceStateRoots,
  InventoryOnceIndexedState,
  inventoryOnceReservationIndexVersionFact,
  inventoryOnceStatePlan,
  inventoryOnceStatePlanFromWorlds,
} from '../src/document-storage/indexed-state.js';
import { createAtomicDocumentInventoryOnceDurableStorage } from '../src/document-storage-api.js';
import { InventoryOnceIndexedReservations } from '../src/document-storage/indexed-reservations.js';
import type {
  InventoryOnceReservationInterval,
  InventoryOnceReservationTreeNode,
  InventoryOnceReservationTreeRoot,
} from '../src/document-storage/indexed-reservation-tree.js';

/** Count the selected-position inputs supplied to the real matcher without changing its rules or caller data. */
vi.mock('../src/storage-api.js', async (importOriginal) => {
  /** Keep every storage owner from the installed package, including the matcher called by this wrapper. */
  const actual = await importOriginal<typeof import('../src/storage-api.js')>();
  return {
    ...actual,
    /** Record the supplied public inputs while running the unchanged real matcher. */
    inventoryReservationIndexClauses: vi.fn(actual.inventoryReservationIndexClauses),
    inventoryReservationMatchesQuery: vi.fn(actual.inventoryReservationMatchesQuery),
  };
});

/** Fixed physical scope; these tests exercise persistence, not reservation admission or stock arithmetic. */
const positionA: InventoryStockPositionKey = {
  itemId: 'interval-item',
  itemRevisionId: 'interval-item-v1',
  placementNodeId: 'interval-shelf',
  lotId: 'lot-a',
  ownerId: 'owner-a',
};
const positionB: InventoryStockPositionKey = { ...positionA, lotId: 'lot-b' };
const one = quantity({ amountMinor: 1, decimals: 0, unit: 'each' });
const activeKey = JSON.stringify(['active']);

/** The same immutable declaration supplies dimensions to incremental publication, full-world indexing and ordinary queries. */
const item = defineScalarInventoryItem({
  itemId: positionA.itemId,
  revisionId: positionA.itemRevisionId,
  unit: 'each',
  qualifiedDimensions: [
    { dimensionId: 'temperature', description: 'Storage temperature when known' },
    { dimensionId: 'grade', description: 'Quality grade when known' },
  ],
});
/** Resolve the declaration once; every callback returns its same read-only dimension list. */
const qualifiedDimensionIds: readonly string[] = item.qualifiedDimensions.map(
  (dimension) => dimension.dimensionId
);
/** Deliberate full-world fixtures retain a real catalogue snapshot for the broad claims they contain. */
const catalog = inventoryCatalogSnapshot(
  defineInventoryCatalog({
    itemRevisions: [item],
    activeItemRevisionIds: { [item.itemId]: item.revisionId },
  })
);

/** Explicit physical fixture inputs; core is the only production lifecycle admission owner. */
interface OperationInput {
  /** Unique immutable lifecycle operation identity. */
  readonly id: string;
  /** Accepted durable order of this lifecycle version. */
  readonly sequence: number;
  /** Occurrence time, including equal or negative timestamps. */
  readonly at: number;
  /** Prior immutable version when refining, allocating, or closing an existing claim. */
  readonly previous?: InventoryReservationOperation;
  /** Optional changed selector for a refinement fixture. */
  readonly selector?: InventoryStockSelector;
  /** Optional exact held positions for an allocation fixture. */
  readonly allocations?: readonly InventoryReservationAllocation[];
  /** Optional terminal status for a close fixture. */
  readonly status?: InventoryReservationStatus;
  /** Lifecycle kind, inferred as create or refine when omitted. */
  readonly kind?: InventoryReservationOperationKind;
  /** Requested amount for wide exact-allocation fixtures, inherited from an earlier version when omitted. */
  readonly requested?: InventoryReservationOperation['reservationAfter']['requested'];
  /** Optional expiry bound, inherited from an earlier version when omitted. */
  readonly expiresAt?: number;
}

/** Construct typed immutable evidence without embedding a second business reducer in the fixture. */
function operation(input: OperationInput): InventoryReservationOperation {
  const previous = input.previous?.reservationAfter;
  const reservationId = previous?.reservationId ?? input.id;
  const status = input.status ?? previous?.status ?? InventoryReservationStatus.Active;
  const expiresAt = input.expiresAt ?? previous?.expiresAtEpochMs;
  return {
    operationId: input.id,
    reservationId,
    kind:
      input.kind ??
      (previous
        ? InventoryReservationOperationKind.Refine
        : InventoryReservationOperationKind.Create),
    intentFingerprint: 'physical-index:' + input.id,
    lifecycleSequence: input.sequence,
    reservationAfter: {
      reservationId,
      operationId: previous?.operationId ?? input.id,
      itemRevisionId: positionA.itemRevisionId,
      selector: input.selector ?? previous?.selector ?? { itemId: positionA.itemId },
      requested: input.requested ?? previous?.requested ?? one,
      createdAtEpochMs: previous?.createdAtEpochMs ?? input.at,
      status,
      allocations: input.allocations ?? previous?.allocations ?? [],
      lastChangedAtEpochMs: input.at,
      ...(expiresAt === undefined ? {} : { expiresAtEpochMs: expiresAt }),
      ...(status === InventoryReservationStatus.Active ? {} : { statusAtEpochMs: input.at }),
    },
  };
}

/** Deterministic write interruption shared by creates and conditional replacements. */
interface WriteFault {
  /** Actual durable writes permitted before every further write fails. */
  remaining?: number;
}

/** Real indexed-state logic over an exact-key memory document port; scan APIs are forbidden. */
async function createFixture(initialize = true) {
  /** Native document identity includes its private Parse class, just like the real adapter. */
  const documents = new Map<string, InventoryOnceAtomicDocument>();
  /** Count returned fact rows by physical family independently of batch size. */
  const reads = new Map<string, number>();
  /** Serialized bytes returned by the actual document port, so a small row count cannot hide a whole wide claim. */
  const readBytes = new Map<string, number>();
  /** A test can interrupt publication while retaining every already-written native row. */
  const fault: WriteFault = {};
  /** Count exact declaration requests separately from document reads; no implicit empty context is available. */
  const qualifiedDimensionIdsForRevision = vi.fn((itemRevisionId: string): readonly string[] => {
    if (itemRevisionId !== item.revisionId)
      throw new Error('Reservation fixture has no declared dimensions for this revision.');
    return qualifiedDimensionIds;
  });
  const allowWrite = (): void => {
    if (fault.remaining === undefined) return;
    if (fault.remaining === 0) throw new Error('Interrupted reservation index apply.');
    fault.remaining--;
  };
  const readDocument = (className: string, id: string): InventoryOnceAtomicDocument | undefined => {
    const document = documents.get(className + ':' + id);
    const kind = document?.recordKind;
    if (typeof kind === 'string') {
      reads.set(kind, (reads.get(kind) ?? 0) + 1);
      readBytes.set(kind, (readBytes.get(kind) ?? 0) + Buffer.byteLength(JSON.stringify(document)));
    }
    return document;
  };
  const port: InventoryOnceAtomicDocumentPort = {
    ensureClass: async () => {},
    read: async (className, id) => readDocument(className, id),
    readMany: async (className, ids) => ids.map((id) => readDocument(className, id)),
    readStateRecords: async () => {
      throw new Error('Reservation interval test forbids native table scans.');
    },
    readJournalPostings: async () => {
      throw new Error('Reservation interval test forbids journal reads.');
    },
    create: async (className, id, document) => {
      const key = className + ':' + id;
      if (documents.has(key)) return InventoryOnceAtomicCreateResult.Existing;
      allowWrite();
      documents.set(key, { ...document });
      return InventoryOnceAtomicCreateResult.Created;
    },
    compareAndSet: async (className, id, expected, replacement) => {
      const key = className + ':' + id;
      const previous = documents.get(key);
      if (!previous || Object.entries(expected).some(([field, value]) => previous[field] !== value))
        return false;
      allowWrite();
      // The port applies supplied columns only; head publication updates one cursor.
      documents.set(key, { ...previous, ...replacement });
      return true;
    },
  };
  const state = new InventoryOnceIndexedState(port, 'reservation-interval-unit');
  const roots = emptyInventoryOnceStateRoots();
  if (initialize)
    await state.apply({ rows: [inventoryOnceReservationIndexVersionFact()], roots }, 0);
  return {
    port,
    documents,
    reads,
    readBytes,
    fault,
    state,
    roots,
    qualifiedDimensionIdsForRevision,
    index: new InventoryOnceIndexedReservations(state),
  };
}

/** Stored document port and query counters shared by the reservation index tests. */
type IndexFixture = Awaited<ReturnType<typeof createFixture>>;

/** Freeze one actual incremental plan without writing any state rows. */
async function prepare(fixture: IndexFixture, next: InventoryReservationOperation) {
  const previousOperation = await fixture.state.value<InventoryReservationOperation>(
    Kind.ReservationCurrentOperation,
    next.reservationId
  );
  const changes = await fixture.index.prepare({
    ...(previousOperation === undefined ? {} : { previousOperation }),
    operation: next,
    qualifiedDimensionIdsForRevision: fixture.qualifiedDimensionIdsForRevision,
  });
  return inventoryOnceStatePlan(changes.before, changes.after, fixture.roots);
}

/** Publish one fixture lifecycle revision through the production state-plan repair method. */
async function publish(fixture: IndexFixture, next: InventoryReservationOperation) {
  const plan = await prepare(fixture, next);
  await fixture.state.apply(plan, next.lifecycleSequence);
  return plan;
}

/** Explicit full-world materialization is allowed during fixture setup and rebuild only. */
function worldFromOperations(
  operations: readonly InventoryReservationOperation[],
  revision: number
): InventoryWorldState {
  const world = emptyInventoryWorldState();
  return {
    ...world,
    revision,
    catalog,
    catalogCommitment: inventoryCatalogRootFromSnapshot(catalog),
    reservations: {
      reservations: Object.fromEntries(
        operations.map((value) => [value.reservationId, value.reservationAfter])
      ),
      operations: Object.fromEntries(operations.map((value) => [value.operationId, value])),
    },
  };
}

/** Compare observable selected lifecycle identities without depending on payload property order. */
async function selected(
  fixture: IndexFixture,
  atEpochMs: number,
  position?: InventoryStockPositionKey
): Promise<string[]> {
  const result = await fixture.index.query(
    {
      atEpochMs,
      ...(position === undefined
        ? {}
        : { positions: [{ position, ancestry: [positionA.placementNodeId!] }] }),
    },
    fixture.qualifiedDimensionIdsForRevision
  );
  return result.operations.map((value) => value.operationId);
}

describe('InventoryOnce physical reservation interval index', () => {
  it('requires an explicit index marker instead of treating an uninitialized namespace as empty', async () => {
    const fixture = await createFixture(false);
    const first = operation({ id: 'uninitialized', sequence: 1, at: 0 });
    await expect(selected(fixture, 10)).rejects.toThrow('explicit initialization');
    await expect(prepare(fixture, first)).rejects.toThrow('explicit initialization');
    expect(fixture.documents.size).toBe(0);
    await fixture.state.apply(
      { rows: [inventoryOnceReservationIndexVersionFact()], roots: fixture.roots },
      0
    );
    expect(await selected(fixture, 10)).toEqual([]);
  });

  it('loads declared dimensions only for active broad lifecycle rows and ordinary position queries', async () => {
    const fixture = await createFixture();
    const exact = operation({
      id: 'dimension-free-exact',
      sequence: 1,
      at: 0,
      allocations: [{ position: positionA, quantity: one }],
    });
    const released = operation({
      id: 'dimension-free-release',
      sequence: 2,
      at: 20,
      previous: exact,
      kind: InventoryReservationOperationKind.Release,
      status: InventoryReservationStatus.Released,
    });
    await publish(fixture, exact);
    await publish(fixture, released);
    expect(fixture.qualifiedDimensionIdsForRevision).not.toHaveBeenCalled();
    expect(
      (
        await fixture.index.query(
          {
            selection: InventoryReservationQuerySelection.ExactAllocations,
            itemRevisionId: item.revisionId,
            atEpochMs: 10,
            positions: [{ position: positionA, ancestry: [] }],
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations
    ).toEqual([exact]);
    expect(
      (
        await fixture.index.query(
          {
            selection: InventoryReservationQuerySelection.BroadRepresentatives,
            itemRevisionId: item.revisionId,
            atEpochMs: 10,
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations
    ).toEqual([]);
    expect(
      (
        await fixture.index.query(
          {
            itemRevisionId: item.revisionId,
            atEpochMs: 10,
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations
    ).toEqual([exact]);
    expect(
      (
        await fixture.index.query(
          {
            atEpochMs: 10,
            positions: [{ position: positionA, ancestry: [], deficitPool: true }],
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations
    ).toEqual([exact]);
    expect(
      await fixture.index.queryExactEvidence({
        itemRevisionId: item.revisionId,
        atEpochMs: 10,
        positions: [positionA],
      })
    ).toHaveLength(1);
    expect(fixture.qualifiedDimensionIdsForRevision).not.toHaveBeenCalled();
    const broad = operation({ id: 'dimension-required-broad', sequence: 3, at: 0 });
    await publish(fixture, broad);
    expect(fixture.qualifiedDimensionIdsForRevision).toHaveBeenCalledTimes(1);
    expect(fixture.qualifiedDimensionIdsForRevision).toHaveBeenCalledWith(item.revisionId);
    fixture.qualifiedDimensionIdsForRevision.mockClear();
    expect(await selected(fixture, 10, positionA)).toEqual([exact.operationId, broad.operationId]);
    expect(fixture.qualifiedDimensionIdsForRevision).toHaveBeenCalledTimes(1);
  });

  it.each([
    [30, 20, 10],
    [10, 20, 30],
    [30, 10, 20],
    [10, 30, 20],
  ])(
    'preserves all intervals through the AVL insertion order %i, %i, %i',
    async (first, second, third) => {
      const fixture = await createFixture();
      const operations = [first, second, third].map((at, index) =>
        operation({ id: 'rotation-' + index, sequence: index + 1, at })
      );
      for (const value of operations) await publish(fixture, value);
      expect(await selected(fixture, 100)).toEqual(operations.map((value) => value.operationId));
      const root = await fixture.state.value<InventoryOnceReservationTreeRoot>(
        Kind.ReservationIndexRoot,
        activeKey
      );
      expect(root?.operationId).toBe(
        operations.find((value) => value.reservationAfter.lastChangedAtEpochMs === 20)?.operationId
      );
      const node = await fixture.state.value<InventoryOnceReservationTreeNode>(
        Kind.ReservationIndexNode,
        JSON.stringify([activeKey, root!.operationId])
      );
      expect(node?.height).toBe(2);
      expect(node?.size).toBe(3);
      expect(node?.latestUntil).toBeNull();
    }
  );

  it('closes equal-time predecessors before selector filtering and retains honest past versions after release', async () => {
    const fixture = await createFixture();
    const created = operation({
      id: 'claim-create',
      sequence: 1,
      at: 10,
      selector: { itemId: positionA.itemId, lotIds: ['lot-a', 'lot-b'] },
    });
    const refined = operation({
      id: 'claim-refine',
      sequence: 2,
      at: 20,
      previous: created,
      selector: { itemId: positionA.itemId, lotIds: ['lot-b'] },
    });
    const allocated = operation({
      id: 'claim-allocate',
      sequence: 3,
      at: 20,
      previous: refined,
      kind: InventoryReservationOperationKind.Allocate,
      allocations: [{ position: positionB, quantity: one }],
    });
    const released = operation({
      id: 'claim-release',
      sequence: 4,
      at: 30,
      previous: allocated,
      kind: InventoryReservationOperationKind.Release,
      status: InventoryReservationStatus.Released,
    });
    for (const value of [created, refined, allocated, released]) await publish(fixture, value);
    expect(await selected(fixture, 19, positionA)).toEqual([created.operationId]);
    expect(await selected(fixture, 20, positionA)).toEqual([]);
    expect(await selected(fixture, 20, positionB)).toEqual([allocated.operationId]);
    expect(await selected(fixture, 29, positionB)).toEqual([allocated.operationId]);
    expect(await selected(fixture, 30)).toEqual([]);
    expect(
      await fixture.state.value(Kind.ReservationCurrentOperation, created.reservationId)
    ).toEqual(released);
    expect(await fixture.state.value(Kind.ReservationOperation, allocated.operationId)).toEqual(
      allocated
    );
    const exact = await fixture.state.value<InventoryOnceReservationInterval>(
      Kind.ReservationIndexInterval,
      allocated.operationId
    );
    expect(exact).toMatchObject({
      operationId: allocated.operationId,
      reservationId: created.reservationId,
      lifecycleSequence: allocated.lifecycleSequence,
      from: 20,
      until: 30,
    });
  });

  it.each([32, 256])(
    'prunes %i expired and future same-pool intervals before lifecycle hydration',
    async (size) => {
      const fixture = await createFixture(false);
      const operations: InventoryReservationOperation[] = [];
      for (let index = 0; index < size; index++) {
        operations.push(
          operation({
            id: 'expired-' + index,
            sequence: index * 2 + 1,
            at: -size * 4 + index,
            expiresAt: -size * 2 + index,
          })
        );
        operations.push(
          operation({
            id: 'future-' + index,
            sequence: index * 2 + 2,
            at: size * 2 + index,
            expiresAt: size * 4 + index,
          })
        );
      }
      const matching = operation({
        id: 'matching-time',
        sequence: operations.length + 1,
        at: -1,
        expiresAt: 1,
      });
      operations.push(matching);
      const world = worldFromOperations(operations, operations.length);
      await fixture.state.apply(
        inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
        world.revision
      );
      fixture.reads.clear();
      expect(await selected(fixture, 0)).toEqual([matching.operationId]);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(1);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(1);
      const nodeReads = fixture.reads.get(Kind.ReservationIndexNode) ?? 0;
      expect(nodeReads).toBeLessThanOrEqual(4 * Math.ceil(Math.log2(operations.length + 1)) + 4);
      expect(nodeReads).toBeLessThan(size);
      fixture.reads.clear();
      expect(await selected(fixture, 1)).toEqual([]);
      expect(fixture.reads.get(Kind.ReservationOperation) ?? 0).toBe(0);
      expect(fixture.reads.get(Kind.ReservationIndexInterval) ?? 0).toBe(0);
    }
  );

  it.each([32, 256])(
    'prunes %i differently qualified live claims before interval and operation hydration',
    async (size) => {
      const fixture = await createFixture(false);
      /** Broad wildcard, presence, absence and a conflicting second dimension share every ordinary physical identity. */
      const operations = [
        operation({ id: 'qualified-any', sequence: 1, at: 0 }),
        operation({
          id: 'qualified-present',
          sequence: 2,
          at: 0,
          selector: {
            itemId: item.itemId,
            qualifiedDimensions: [
              { dimensionId: 'temperature', kind: InventoryOptionalIdentityConstraintKind.Present },
            ],
          },
        }),
        operation({
          id: 'qualified-absent',
          sequence: 3,
          at: 0,
          selector: {
            itemId: item.itemId,
            qualifiedDimensions: [
              { dimensionId: 'temperature', kind: InventoryOptionalIdentityConstraintKind.Absent },
              { dimensionId: 'grade', kind: InventoryOptionalIdentityConstraintKind.Absent },
            ],
          },
        }),
        operation({
          id: 'qualified-wrong-grade',
          sequence: 4,
          at: 0,
          selector: {
            itemId: item.itemId,
            qualifiedDimensions: [
              { dimensionId: 'temperature', valueIds: ['cold'] },
              { dimensionId: 'grade', valueIds: ['b'] },
            ],
          },
        }),
      ];
      for (let index = 0; index < size; index++) {
        operations.push(
          operation({
            id: 'qualified-wrong-temperature-' + index,
            sequence: operations.length + 1,
            at: 0,
            selector: {
              itemId: item.itemId,
              qualifiedDimensions: [
                { dimensionId: 'temperature', valueIds: ['elsewhere-' + index] },
                { dimensionId: 'grade', valueIds: ['a'] },
              ],
            },
          })
        );
      }
      const world = worldFromOperations(operations, operations.length);
      await fixture.state.apply(
        inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
        world.revision
      );
      /** Incremental publication must produce the same qualified postings as the full-world producer. */
      const matching = operation({
        id: 'qualified-value',
        sequence: operations.length + 1,
        at: 0,
        selector: {
          itemId: item.itemId,
          qualifiedDimensions: [
            { dimensionId: 'temperature', valueIds: ['cold'] },
            { dimensionId: 'grade', valueIds: ['a'] },
          ],
        },
      });
      await publish(fixture, matching);
      const qualifiedPosition: InventoryStockPositionKey = {
        ...positionA,
        qualifiedDimensions: [
          { dimensionId: 'temperature', valueId: 'cold' },
          { dimensionId: 'grade', valueId: 'a' },
        ],
      };
      fixture.qualifiedDimensionIdsForRevision.mockClear();
      fixture.reads.clear();
      expect(await selected(fixture, 10, qualifiedPosition)).toEqual([
        'qualified-any',
        'qualified-present',
        'qualified-value',
      ]);
      expect(fixture.qualifiedDimensionIdsForRevision).toHaveBeenCalledTimes(1);
      // Temperature selects four candidates; the independent grade group rejects the fourth before operation hydration.
      expect(fixture.reads.get(Kind.ReservationIndexNode)).toBe(4);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(4);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(3);
      fixture.reads.clear();
      expect(await selected(fixture, 10, positionA)).toEqual(['qualified-absent', 'qualified-any']);
      expect(fixture.reads.get(Kind.ReservationIndexNode)).toBe(2);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(2);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(2);
      fixture.qualifiedDimensionIdsForRevision.mockClear();
      fixture.reads.clear();
      const deficit = await fixture.index.query(
        {
          atEpochMs: 10,
          positions: [
            {
              position: qualifiedPosition,
              ancestry: [positionA.placementNodeId!],
              deficitPool: true,
            },
          ],
        },
        fixture.qualifiedDimensionIdsForRevision
      );
      expect(deficit.operations.map((value) => value.operationId)).toEqual(
        [...operations, matching].map((value) => value.operationId).sort()
      );
      expect(fixture.qualifiedDimensionIdsForRevision).not.toHaveBeenCalled();
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(size + 5);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(size + 5);
    }
  );

  it('intersects all core key groups before hydrating live but ineligible same-pool operations', async () => {
    const fixture = await createFixture(false);
    const operations: InventoryReservationOperation[] = [];
    for (let index = 0; index < 24; index++) {
      operations.push(
        operation({
          id: 'wrong-owner-' + index,
          sequence: operations.length + 1,
          at: 0,
          selector: { itemId: positionA.itemId, lotIds: ['lot-a'], ownerIds: ['owner-b'] },
        })
      );
      operations.push(
        operation({
          id: 'wrong-lot-' + index,
          sequence: operations.length + 1,
          at: 0,
          selector: { itemId: positionA.itemId, lotIds: ['lot-b'], ownerIds: ['owner-a'] },
        })
      );
    }
    const world = worldFromOperations(operations, operations.length);
    await fixture.state.apply(
      inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
      world.revision
    );
    fixture.reads.clear();
    expect(await selected(fixture, 10, positionA)).toEqual([]);
    expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(24);
    expect(fixture.reads.get(Kind.ReservationOperation) ?? 0).toBe(0);
    const matching = operation({
      id: 'matching-intersection',
      sequence: operations.length + 1,
      at: 0,
      selector: { itemId: positionA.itemId, lotIds: ['lot-a'], ownerIds: ['owner-a'] },
    });
    await publish(fixture, matching);
    fixture.reads.clear();
    expect(await selected(fixture, 10, positionA)).toEqual([matching.operationId]);
    expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(25);
    expect(fixture.reads.get(Kind.ReservationOperation)).toBe(1);
  });

  /** Only position-based modes belong to this fixture; the revision-wide broad query has different inputs. */
  const positionQuerySelections: readonly (
    | InventoryReservationQuerySelection.Matching
    | InventoryReservationQuerySelection.ExactAllocations
  )[] = [
    InventoryReservationQuerySelection.Matching,
    InventoryReservationQuerySelection.ExactAllocations,
  ];
  it.each(positionQuerySelections)(
    'bounds the selected-position inputs passed to the real matcher for 32 disjoint claims (%s)',
    async (selection) => {
      const fixture = await createFixture(false);
      /** Each selected shelf has one separate claim and exactly one held position. */
      const positions = Array.from({ length: 32 }, (_, index) => ({
        ...positionA,
        /** Distinct shelves keep the claims disjoint while every query still selects the same item revision. */
        placementNodeId: 'selected-shelf-' + String(index).padStart(2, '0'),
      }));
      /** Retain the earlier broad version so the query must choose each later allocation at its exact cut. */
      const history: InventoryReservationOperation[] = [];
      /** These are the only immutable operation identities the selected query may return. */
      const allocationOperationIds: string[] = [];
      for (const position of positions) {
        /** This broad claim ends when its allocation starts at time 10. */
        const created = operation({
          id: position.placementNodeId + '-create',
          sequence: history.length + 1,
          at: 0,
          selector: { itemId: position.itemId, placementNodeIds: [position.placementNodeId] },
        });
        /** The accepted latest version holds only this claim's own selected position. */
        const allocated = operation({
          id: position.placementNodeId + '-allocate',
          sequence: history.length + 2,
          at: 10,
          previous: created,
          kind: InventoryReservationOperationKind.Allocate,
          allocations: [{ position, quantity: one }],
        });
        history.push(created, allocated);
        allocationOperationIds.push(allocated.operationId);
      }
      const world = worldFromOperations(history, history.length);
      await fixture.state.apply(
        inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
        world.revision
      );
      /** Observe total selected positions supplied at the shared export boundary; all input records stay plain data. */
      const matcher = vi.mocked(inventoryReservationMatchesQuery);
      matcher.mockClear();
      fixture.reads.clear();
      const result = await fixture.index.query(
        {
          selection,
          atEpochMs: 10,
          itemRevisionId: positionA.itemRevisionId,
          positions: positions.map((position) => ({
            /** Exact plain stock key supplied to the public query. */
            position,
            /** Real direct-to-root path for this standalone shelf. */
            ancestry: [position.placementNodeId],
          })),
        },
        fixture.qualifiedDimensionIdsForRevision
      );
      /** Adding each supplied list length catches repeated full-input matching without timing the test process. */
      let suppliedPositions = 0;
      for (const [, input] of matcher.mock.calls) suppliedPositions += input.positions?.length ?? 0;
      expect(result.operations.map((value) => value.operationId)).toEqual(
        allocationOperationIds.sort()
      );
      expect(suppliedPositions).toBeGreaterThanOrEqual(positions.length);
      expect(suppliedPositions).toBeLessThanOrEqual(4 * positions.length);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(positions.length);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(positions.length);
    }
  );

  it('reads the shared ancestry posting keys once even for many lots with no claims', async () => {
    const fixture = await createFixture();
    const ancestry = Array.from({ length: 64 }, (_, index) => 'node-' + index);
    const positions = Array.from({ length: 128 }, (_, index) => ({
      position: { ...positionA, lotId: 'lot-' + index, placementNodeId: ancestry[0]! }, ancestry,
    }));
    const builder = vi.mocked(inventoryReservationIndexClauses);
    const build = builder.getMockImplementation()!;
    let sharedKeyReads = 0;
    builder.mockImplementationOnce((...args) => {
      const measured = new Map<readonly string[], readonly string[]>();
      return build(...args).map(clause => ({ ...clause, groups: clause.groups.map(group => {
        if (group.keys.length !== ancestry.length + 1) return group;
        let keys = measured.get(group.keys);
        if (!keys) {
          const counted = group.keys.slice();
          group.keys.forEach((key, index) => Object.defineProperty(counted, index, {
            get() { sharedKeyReads++; return key; },
          }));
          keys = counted;
          measured.set(group.keys, keys);
        }
        return { keys };
      }) }));
    });
    const result = await fixture.index.query({ atEpochMs: 10, positions }, fixture.qualifiedDimensionIdsForRevision);
    expect(result.operations).toEqual([]);
    expect(sharedKeyReads).toBeGreaterThanOrEqual(ancestry.length + 1);
    expect(sharedKeyReads).toBeLessThanOrEqual(2 * (ancestry.length + 1));
  });

  it.each([[64, true], [128, true], [64, false]] as const)(
    'keeps shared shelf posting work linear for %i selected lots (eligible: %s)', async (count, eligible) => {
    const fixture = await createFixture(false);
    const history: InventoryReservationOperation[] = [];
    const positions = [];
    for (let index = 0; index < count; index++) {
      history.push(operation({
        id: 'shelf-claim-' + index, sequence: index + 1, at: 0,
        selector: { itemId: positionA.itemId, placementNodeIds: ['interval-shelf'],
          ...(eligible ? {} : { ownerIds: ['unselected-owner-' + index] }),
        },
      }));
      if (!eligible) history.push(operation({
        id: 'other-shelf-' + index, sequence: count + index + 1, at: 0,
        selector: { itemId: positionA.itemId, placementNodeIds: ['other-shelf'], ownerIds: [positionA.ownerId!] },
      }));
      positions.push({ position: { ...positionA, lotId: 'selected-lot-' + index }, ancestry: ['interval-shelf'] });
    }
    const world = worldFromOperations(history, history.length);
    await fixture.state.apply(inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots), world.revision);
    // Instrument the real core-posting groups, including their reads during routing and residual matching.
    const builder = vi.mocked(inventoryReservationIndexClauses);
    const build = builder.getMockImplementation()!;
    let keyGroupReads = 0;
    builder.mockImplementationOnce((...input) => build(...input).map(clause => ({
      ...clause,
      groups: clause.groups.map(group => ({
        get keys() { keyGroupReads++; return group.keys; },
      })),
    })));
    const matcher = vi.mocked(inventoryReservationMatchesQuery);
    matcher.mockClear();
    fixture.reads.clear();
    const result = await fixture.index.query({ atEpochMs: 10, positions }, fixture.qualifiedDimensionIdsForRevision);
    expect(result.operations.map(value => value.operationId)).toEqual(eligible ? history.map(value => value.operationId).sort() : []);
    expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(count);
    expect(fixture.reads.get(Kind.ReservationOperation) ?? 0).toBe(eligible ? count : 0);
    expect(matcher).toHaveBeenCalledTimes(eligible ? count : 0);
    expect(keyGroupReads).toBeLessThanOrEqual((eligible ? 31 : 46) * count);
  });

  it.each([32, 64])('does not hydrate %i live shelf intervals for an expired required lot', async count => {
    const fixture = await createFixture(false);
    const shelf = positionA.placementNodeId!;
    const lotId = 'target-lot';
    const history: InventoryReservationOperation[] = [];
    for (let index = 0; index < count; index++) {
      history.push(operation({ id: 'shelf-' + index, sequence: index + 1, at: 0,
        selector: { itemId: positionA.itemId, placementNodeIds: [shelf], lotIds: ['other-lot'] } }));
    }
    for (let index = 0; index <= count; index++) {
      history.push(operation({ id: 'expired-target-' + index, sequence: count + index + 1,
        at: 0, expiresAt: 5,
        selector: { itemId: positionA.itemId, placementNodeIds: ['other-shelf'], lotIds: [lotId] } }));
    }
    const world = worldFromOperations(history, history.length);
    await fixture.state.apply(inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots), world.revision);
    fixture.reads.clear();
    expect(await selected(fixture, 10, { ...positionA, lotId })).toEqual([]);
    expect(fixture.reads.get(Kind.ReservationIndexInterval) ?? 0).toBe(0);
    expect(fixture.reads.get(Kind.ReservationIndexNode) ?? 0).toBeLessThan(count);
    const wildcard = operation({ id: 'live-wildcard', sequence: history.length + 1, at: 0,
      selector: { itemId: positionA.itemId, placementNodeIds: [shelf] } });
    await publish(fixture, wildcard);
    expect(await selected(fixture, 10, { ...positionA, lotId })).toEqual(['live-wildcard']);
    await publish(fixture, operation({ id: 'released-wildcard', sequence: history.length + 2, at: 8,
      previous: wildcard, kind: InventoryReservationOperationKind.Release,
      status: InventoryReservationStatus.Released }));
    expect(await selected(fixture, 7, { ...positionA, lotId })).toEqual(['live-wildcard']);
    fixture.reads.clear();
    expect(await selected(fixture, 10, { ...positionA, lotId })).toEqual([]);
    expect(fixture.reads.get(Kind.ReservationIndexInterval) ?? 0).toBe(0);
  });

  it.each([[32, 1], [32, 32], [64, 32], [64, 128]])(
    'routes %i distinct lot claims on the same shelf with %i ancestors', async (count, depth) => {
    const fixture = await createFixture(false);
    const shelf = positionA.placementNodeId!;
    // All positions share a real path; a narrow shelf posting still needs one route per distinct lot.
    const ancestry = [shelf, ...Array.from({ length: depth - 1 }, (_, index) => 'ancestor-' + index)];
    const positions = Array.from({ length: count }, (_, index) => ({
      position: { ...positionA, lotId: 'selected-' + index },
      ancestry,
    }));
    const history = positions.map(({ position }, index) => operation({
      id: 'target-' + index, sequence: index + 1, at: 0,
      selector: { itemId: positionA.itemId, placementNodeIds: [shelf], lotIds: [position.lotId] },
    }));
    history.push(operation({
      id: 'wildcard', sequence: count + 1, at: 0,
      selector: { itemId: positionA.itemId, placementNodeIds: [shelf] },
    }));
    for (let index = 0; index < count + 1; index++) history.push(operation({
      id: 'elsewhere-' + index, sequence: count + 2 + index, at: 0,
      selector: { itemId: positionA.itemId, placementNodeIds: ['other-shelf'] },
    }));
    const world = worldFromOperations(history, history.length);
    const storage = createAtomicDocumentInventoryOnceDurableStorage({
      documents: fixture.port,
      namespaceId: 'shared-deep-reservation-routing',
      initialWorld: world,
    });
    // Let the public storage complete native snapshot adoption before counting query reads.
    await storage.querySegmentedReservations({ atEpochMs: 10, positions: [] });
    const builder = vi.mocked(inventoryReservationIndexClauses);
    const build = builder.getMockImplementation()!;
    let keyGroupReads = 0;
    let sharedKeyReads = 0;
    // Keep the planner's actual shared array identity while counting physical key reads.
    const countedArrays = new Map<readonly string[], readonly string[]>();
    builder.mockImplementationOnce((...input) => build(...input).map(clause => ({
      ...clause,
      groups: clause.groups.map(group => {
        let keys = group.keys;
        if (depth > 3 && keys.length === depth + 1) {
          const original = keys;
          let counted = countedArrays.get(original);
          if (!counted) {
            counted = original.slice();
            for (let index = 0; index < original.length; index++) {
              Object.defineProperty(counted, index, {
                get() { sharedKeyReads++; return original[index]!; },
              });
            }
            countedArrays.set(original, counted);
          }
          keys = counted;
        }
        return { get keys() { keyGroupReads++; return keys; } };
      }),
    })));
    const matcher = vi.mocked(inventoryReservationMatchesQuery);
    matcher.mockClear();
    fixture.reads.clear();
    const result = await storage.querySegmentedReservations({ atEpochMs: 10, positions });
    expect(result.operations.map(value => value.operationId)).toEqual(
      history.slice(0, count + 1).map(value => value.operationId).sort()
    );
    expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(count + 1);
    expect(matcher).toHaveBeenCalledTimes(count + 1);
    expect(keyGroupReads).toBeLessThanOrEqual(60 * count);
    if (depth > 3) {
      expect(countedArrays.size).toBe(1);
      // Allow the common postings, one route analysis, and the necessary residual checks.
      expect(sharedKeyReads).toBeLessThanOrEqual(6 * (depth + 1) + 8 * count);
    }
  });

  it('keeps both matching claims when selected positions share a posting, regardless of input order', async () => {
    const fixture = await createFixture(false);
    /** Each selected lot has one matching shelf claim and one unrelated shelf claim. */
    const operations = [
      operation({
        id: 'target-a',
        sequence: 1,
        at: 0,
        selector: {
          itemId: positionA.itemId,
          placementNodeIds: ['interval-shelf'],
          lotIds: ['lot-a'],
        },
      }),
      operation({
        id: 'target-b',
        sequence: 2,
        at: 0,
        selector: {
          itemId: positionA.itemId,
          placementNodeIds: ['interval-shelf'],
          lotIds: ['lot-b'],
        },
      }),
      operation({
        id: 'filler-a',
        sequence: 3,
        at: 0,
        selector: {
          itemId: positionA.itemId,
          placementNodeIds: ['other-shelf'],
          lotIds: ['lot-a'],
        },
      }),
      operation({
        id: 'filler-b',
        sequence: 4,
        at: 0,
        selector: {
          itemId: positionA.itemId,
          placementNodeIds: ['other-shelf'],
          lotIds: ['lot-b'],
        },
      }),
    ];
    const world = worldFromOperations(operations, operations.length);
    await fixture.state.apply(
      inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
      world.revision
    );
    // Both origins reach the shared shelf posting; dropping either origin loses a different target claim.
    for (const positions of [
      [positionA, positionB],
      [positionB, positionA],
    ]) {
      fixture.reads.clear();
      const result = await fixture.index.query(
        {
          atEpochMs: 10,
          positions: positions.map((position) => ({
            /** Select the same two plain stock keys in each order. */
            position,
            /** Both selected lots belong to this shelf, not the filler claims' shelf. */
            ancestry: ['interval-shelf'],
          })),
        },
        fixture.qualifiedDimensionIdsForRevision
      );
      expect(result.operations.map((value) => value.operationId)).toEqual(['target-a', 'target-b']);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(2);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(2);
    }
  });

  it('selects two distinct latest broad claims across same-time refinement, allocation, release and future changes', async () => {
    const fixture = await createFixture();
    /** Several retained versions of this identity must still consume only one broad representative slot. */
    const own = operation({ id: 'a-own-create', sequence: 1, at: 0 });
    const refined = operation({
      id: 'a-own-refine',
      sequence: 2,
      at: 5,
      previous: own,
      selector: { itemId: positionA.itemId, lotIds: ['lot-a'] },
    });
    const sameTime = operation({
      id: 'a-own-refine-again',
      sequence: 3,
      at: 5,
      previous: refined,
      selector: { itemId: positionA.itemId, lotIds: ['lot-a'], ownerIds: ['owner-a'] },
    });
    const allocated = operation({
      id: 'a-own-allocate',
      sequence: 4,
      at: 10,
      previous: sameTime,
      kind: InventoryReservationOperationKind.Allocate,
      allocations: [{ position: positionA, quantity: one }],
    });
    const released = operation({
      id: 'a-own-release',
      sequence: 5,
      at: 20,
      previous: allocated,
      kind: InventoryReservationOperationKind.Release,
      status: InventoryReservationStatus.Released,
    });
    // A revision-wide diagnostic must retain this peer even though its selector does not match positionA.
    const peer = operation({
      id: 'b-peer-create',
      sequence: 6,
      at: 1,
      selector: { itemId: positionA.itemId, placementNodeIds: ['other-shelf'] },
    });
    const future = operation({ id: 'c-future-create', sequence: 7, at: 30 });
    const expired = operation({ id: 'd-expired-create', sequence: 8, at: -5, expiresAt: 0 });
    const elsewhere = operation({
      id: 'e-exact-elsewhere',
      sequence: 9,
      at: 0,
      allocations: [{ position: positionB, quantity: one }],
    });
    for (const value of [
      own,
      refined,
      sameTime,
      allocated,
      released,
      peer,
      future,
      expired,
      elsewhere,
    ]) {
      await publish(fixture, value);
    }
    /** This internal diagnostic has no physical-position overlap restriction or public pagination cursor. */
    const broadAt = async (atEpochMs: number) =>
      (
        await fixture.index.query(
          {
            selection: InventoryReservationQuerySelection.BroadRepresentatives,
            itemRevisionId: positionA.itemRevisionId,
            atEpochMs,
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations;
    expect((await broadAt(-1)).map((value) => value.operationId)).toEqual([expired.operationId]);
    expect((await broadAt(4)).map((value) => value.operationId)).toEqual([
      own.operationId,
      peer.operationId,
    ]);
    const afterSameTime = await broadAt(5);
    expect(afterSameTime.map((value) => value.operationId)).toEqual([
      sameTime.operationId,
      peer.operationId,
    ]);
    expect(
      afterSameTime
        .filter((value) => value.reservationId !== own.reservationId)
        .map((value) => value.reservationId)
    ).toEqual([peer.reservationId]);
    expect((await broadAt(10)).map((value) => value.operationId)).toEqual([peer.operationId]);
    expect((await broadAt(20)).map((value) => value.operationId)).toEqual([peer.operationId]);
    expect((await broadAt(30)).map((value) => value.operationId)).toEqual([
      peer.operationId,
      future.operationId,
    ]);
    const exactAt = async (atEpochMs: number) =>
      (
        await fixture.index.query(
          {
            selection: InventoryReservationQuerySelection.ExactAllocations,
            itemRevisionId: positionA.itemRevisionId,
            atEpochMs,
            positions: [
              { position: positionA, ancestry: [positionA.placementNodeId!], deficitPool: true },
            ],
          },
          fixture.qualifiedDimensionIdsForRevision
        )
      ).operations;
    expect(await exactAt(5)).toEqual([]);
    expect((await exactAt(10)).map((value) => value.operationId)).toEqual([allocated.operationId]);
    expect(await exactAt(20)).toEqual([]);
  });

  it.each([32, 256])(
    'bounds the broad diagnostic with %i live, expired and future claims in one revision',
    async (size) => {
      const fixture = await createFixture(false);
      const operations: InventoryReservationOperation[] = [];
      for (let index = 0; index < size; index++) {
        const id = String(index).padStart(4, '0');
        operations.push(
          operation({
            id: 'expired-broad-' + id,
            sequence: operations.length + 1,
            at: -20,
            expiresAt: -10,
          })
        );
        operations.push(
          operation({ id: 'future-broad-' + id, sequence: operations.length + 1, at: 10 })
        );
        operations.push(
          operation({ id: 'live-broad-' + id, sequence: operations.length + 1, at: -1 })
        );
      }
      const world = worldFromOperations(operations, operations.length);
      await fixture.state.apply(
        inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
        world.revision
      );
      fixture.reads.clear();
      const result = await fixture.index.query(
        {
          selection: InventoryReservationQuerySelection.BroadRepresentatives,
          itemRevisionId: positionA.itemRevisionId,
          atEpochMs: 0,
        },
        fixture.qualifiedDimensionIdsForRevision
      );
      expect(result.operations.map((value) => value.operationId)).toEqual([
        'live-broad-0000',
        'live-broad-0001',
      ]);
      expect(fixture.reads.get(Kind.ReservationOperation)).toBe(2);
      expect(fixture.reads.get(Kind.ReservationIndexInterval)).toBe(2);
      expect(fixture.reads.get(Kind.ReservationIndexNode) ?? 0).toBeLessThanOrEqual(
        4 * Math.ceil(Math.log2(operations.length + 1)) + 8
      );
    }
  );

  it.each([8, 32])(
    'reads one compact exact hold from a claim with %i allocations, including its old cut after reallocation',
    async (size) => {
      const fixture = await createFixture(false);
      /** All lines belong to this one claim; only the first physical position is requested by the pool read. */
      const allocations = Array.from({ length: size }, (_, index) => ({
        position: { ...positionA, lotId: 'wide-' + String(index).padStart(4, '0') },
        quantity: one,
      }));
      const created = operation({
        id: 'wide-create',
        sequence: 1,
        at: -1,
        requested: quantity({ amountMinor: size, decimals: 0, unit: 'each' }),
      });
      const allocated = operation({
        id: 'wide-allocate',
        sequence: 2,
        at: 0,
        previous: created,
        kind: InventoryReservationOperationKind.Allocate,
        allocations,
      });
      const world = worldFromOperations([created, allocated], 2);
      await fixture.state.apply(
        inventoryOnceStatePlanFromWorlds(undefined, world, fixture.roots),
        2
      );
      fixture.reads.clear();
      fixture.readBytes.clear();
      const query = {
        itemRevisionId: positionA.itemRevisionId,
        atEpochMs: 1,
        positions: [allocations[0]!.position],
      };
      const held = await fixture.index.queryExactEvidence(query);
      expect(held).toEqual([
        expect.objectContaining({
          reservationId: created.reservationId,
          allocations: [allocations[0]],
        }),
      ]);
      expect(fixture.reads.get(Kind.ReservationOperation) ?? 0).toBe(0);
      expect(fixture.reads.get(Kind.ReservationIndexInterval) ?? 0).toBe(0);
      expect(fixture.reads.get(Kind.ReservationCurrentOperation) ?? 0).toBe(0);
      expect(fixture.reads.get(Kind.ReservationIndexNode)).toBe(1);
      expect(fixture.readBytes.get(Kind.ReservationIndexNode) ?? 0).toBeLessThan(4096);
      // Changed-path publication closes the old selected hold and keeps its compact payload for honest past reads.
      const reallocated = operation({
        id: 'wide-reallocate',
        sequence: 3,
        at: 10,
        previous: allocated,
        kind: InventoryReservationOperationKind.Allocate,
        allocations: [
          ...allocations.slice(1),
          { position: { ...positionA, lotId: 'wide-replacement' }, quantity: one },
        ],
      });
      await publish(fixture, reallocated);
      fixture.reads.clear();
      expect(await fixture.index.queryExactEvidence({ ...query, atEpochMs: 9 })).toEqual(held);
      expect(await fixture.index.queryExactEvidence({ ...query, atEpochMs: 10 })).toEqual([]);
      expect(fixture.reads.get(Kind.ReservationOperation) ?? 0).toBe(0);
      expect(fixture.reads.get(Kind.ReservationIndexInterval) ?? 0).toBe(0);
    }
  );

  it('repairs a partially applied rotation from frozen facts and ignores that older plan after release', async () => {
    const fixture = await createFixture();
    const a = operation({ id: 'repair-a', sequence: 1, at: 10 });
    const b = operation({ id: 'repair-b', sequence: 2, at: 20 });
    const c = operation({ id: 'repair-c', sequence: 3, at: 30 });
    await publish(fixture, a);
    await publish(fixture, b);
    const frozen = await prepare(fixture, c);
    const beforeRows = fixture.documents.size;
    fixture.fault.remaining = 4;
    await expect(fixture.state.apply(frozen, 3)).rejects.toThrow(
      'Interrupted reservation index apply'
    );
    expect(fixture.documents.size).toBeGreaterThan(beforeRows);
    delete fixture.fault.remaining;
    await fixture.state.apply(frozen, 3);
    await fixture.state.apply(frozen, 3);
    expect(await selected(fixture, 100)).toEqual([a.operationId, b.operationId, c.operationId]);
    const released = operation({
      id: 'repair-release',
      sequence: 4,
      at: 40,
      previous: c,
      kind: InventoryReservationOperationKind.Release,
      status: InventoryReservationStatus.Released,
    });
    await publish(fixture, released);
    await fixture.state.apply(frozen, 3);
    expect(await selected(fixture, 100)).toEqual([a.operationId, b.operationId]);
    expect(await selected(fixture, 35)).toEqual([a.operationId, b.operationId, c.operationId]);
    expect(await fixture.state.value(Kind.ReservationCurrentOperation, c.reservationId)).toEqual(
      released
    );
  });

  it('replaces the complete physical shape during explicit world indexing after incremental rotations', async () => {
    const fixture = await createFixture();
    const operations = [10, 20, 30, 40].map((at, index) =>
      operation({ id: 'shape-' + (index + 1), sequence: index + 1, at })
    );
    for (const value of operations) await publish(fixture, value);
    const previousRoot = await fixture.state.value<InventoryOnceReservationTreeRoot>(
      Kind.ReservationIndexRoot,
      activeKey
    );
    expect(previousRoot?.operationId).toBe('shape-2');
    const before = worldFromOperations(operations, 4);
    const fifth = operation({ id: 'shape-5', sequence: 5, at: 50 });
    const after = worldFromOperations([...operations, fifth], 5);
    await fixture.state.apply(inventoryOnceStatePlanFromWorlds(before, after, fixture.roots), 5);
    const rebuiltRoot = await fixture.state.value<InventoryOnceReservationTreeRoot>(
      Kind.ReservationIndexRoot,
      activeKey
    );
    expect(rebuiltRoot?.operationId).toBe('shape-3');
    expect(await selected(fixture, 100)).toEqual([
      'shape-1',
      'shape-2',
      'shape-3',
      'shape-4',
      'shape-5',
    ]);
    const extra = operation({ id: 'shape-extra', sequence: 6, at: 15 });
    await publish(fixture, extra);
    expect(await selected(fixture, 100)).toEqual([
      'shape-1',
      'shape-2',
      'shape-3',
      'shape-4',
      'shape-5',
      'shape-extra',
    ]);
  });

  it('keeps unbounded intervals active at the largest safe epoch and expires bounded intervals exactly there', async () => {
    const fixture = await createFixture();
    const open = operation({ id: 'edge-open', sequence: 1, at: Number.MIN_SAFE_INTEGER });
    const expiring = operation({
      id: 'edge-expiry',
      sequence: 2,
      at: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    await publish(fixture, open);
    await publish(fixture, expiring);
    expect(await selected(fixture, Number.MIN_SAFE_INTEGER)).toEqual([open.operationId]);
    expect(await selected(fixture, Number.MAX_SAFE_INTEGER - 1)).toEqual([
      expiring.operationId,
      open.operationId,
    ]);
    expect(await selected(fixture, Number.MAX_SAFE_INTEGER)).toEqual([open.operationId]);
    const openInterval = await fixture.state.value<InventoryOnceReservationInterval>(
      Kind.ReservationIndexInterval,
      open.operationId
    );
    expect(openInterval).toMatchObject({ from: Number.MIN_SAFE_INTEGER, until: null });
    const boundedInterval = await fixture.state.value<InventoryOnceReservationInterval>(
      Kind.ReservationIndexInterval,
      expiring.operationId
    );
    expect(boundedInterval).toMatchObject({ from: 0, until: Number.MAX_SAFE_INTEGER });
  });
});
