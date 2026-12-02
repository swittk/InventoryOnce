import { describe, expect, it, vi } from "vitest";
import {
  InventoryMigrationPlanStatus,
  InventoryMigrationDiagnosticCode,
  InventoryMigrationDiagnosticSeverity,
  applyInventoryMigrationPlan,
  createInventoryLegacyQueryReader,
  createInventoryMigrationPlanFromPlugin,
  createInventoryMigrationPlanFromSourcePlugin,
  defineInventoryLegacyQuery,
  defineInventoryMigration,
  defineInventoryMigrationPlugin,
  defineInventoryMigrationSourcePlugin,
  dryRunInventoryMigration,
  inventoryMigrationPositionsMatch,
  inventoryMigrationProblem,
  inventoryMigrationSnapshotSupersededDisposition,
  readAllInventoryLegacyQuery,
  resumeInventoryMigrationManifest,
  type InventoryMigrationDeclaration,
  type InventoryMigrationDryRun,
  type InventoryMigrationPlan,
  InventoryMigrationSourceDispositionKind,
} from "../src/migrations-api.js";
import {
  InventoryTraceabilityNodeKind,
  InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  inventoryCatalogFromSnapshot,
  type InventoryCatalog,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
} from "../src/index.js";
import {
  InventoryMigrationManifestState,
  InventoryStorageWriteStage,
  createInMemoryInventoryDurableStorage,
  inventoryCatalogRootFromSnapshot,
  type InventoryDurableStorage,
} from "../src/storage-api.js";
import {
  clockAt,
  createTabletCatalog,
  createTestInventory,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";
import {
  abstractInventoryState,
  abstractMigrationState,
} from "./formal-implementation-abstraction.js";

/** Machine-declared trace binding snapshot dispositions to migration/fence refinement. */
const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-SNAPSHOT-SUPERSEDED-WORKFLOW",
] as const;

void FORMAL_IMPLEMENTATION_TRACE_IDS;

/** One typed legacy stock row owned by the test application query. */
interface LegacyStockRow {
  /** Stable source row identity. */
  readonly id: string;
  /** Legacy location identity. */
  readonly placementNodeId: string;
  /** Exact plain-decimal legacy balance. */
  readonly balance: string;
}

/** One typed legacy item-definition row owned by a complete source plugin. */
interface LegacyItemDefinitionRow {
  /** Stable legacy item identity. */
  readonly id: string;
  /** Physical base unit retained by the old system. */
  readonly unit: string;
}

/** One migration adapter boundary and crash side covered by the atomic-cutover matrix. */
interface MigrationStorageFailureCase {
  /** Physical migration write boundary. */
  readonly stage: InventoryStorageWriteStage;
  /** Side of the write where the test throws once. */
  readonly timing: "before" | "after";
}

/** Every migration freeze/stage/publish/compact boundary on both crash sides. */
const migrationStorageFailureCases: readonly MigrationStorageFailureCase[] = [
  { stage: InventoryStorageWriteStage.MigrationBegin, timing: "before" },
  { stage: InventoryStorageWriteStage.MigrationBegin, timing: "after" },
  { stage: InventoryStorageWriteStage.MigrationWorld, timing: "before" },
  { stage: InventoryStorageWriteStage.MigrationWorld, timing: "after" },
  { stage: InventoryStorageWriteStage.MigrationComplete, timing: "before" },
  { stage: InventoryStorageWriteStage.MigrationPublishWorld, timing: "before" },
  { stage: InventoryStorageWriteStage.MigrationPublishWorld, timing: "after" },
  {
    stage: InventoryStorageWriteStage.MigrationCompactManifest,
    timing: "before",
  },
  {
    stage: InventoryStorageWriteStage.MigrationCompactManifest,
    timing: "after",
  },
  { stage: InventoryStorageWriteStage.MigrationComplete, timing: "after" },
];

/** Both crash sides around the terminal unpublished-migration abort write. */
const migrationAbortFailureTimings: readonly ("before" | "after")[] = [
  "before",
  "after",
];

/** Return whether this migration crash side happens after its one world cut became visible. */
function migrationFailurePublishesWorld(
  failureCase: MigrationStorageFailureCase
): boolean {
  if (failureCase.stage === InventoryStorageWriteStage.MigrationPublishWorld) {
    return failureCase.timing === "after";
  }
  if (failureCase.stage === InventoryStorageWriteStage.MigrationCompactManifest)
    return true;
  return (
    failureCase.stage === InventoryStorageWriteStage.MigrationComplete &&
    failureCase.timing === "after"
  );
}

/** Bind one compiled migration to the exact currently published target before apply. */
async function reviewMigrationForStorage(
  catalog: InventoryCatalog,
  storage: InventoryDurableStorage,
  plan: InventoryMigrationPlan
): Promise<InventoryMigrationDryRun> {
  return dryRunInventoryMigration({
    catalog,
    plan,
    targetWorld: await storage.readWorld(),
  });
}

/** Build one typed paged query and expose how many source reads occurred. */
function createLegacyStockQuery(): {
  /** Reusable typed legacy query. */
  readonly query: ReturnType<typeof defineInventoryLegacyQuery<LegacyStockRow>>;
  /** Return current source read count. */
  readonly readCount: () => number;
} {
  let reads = 0;
  const rows: readonly LegacyStockRow[] = [
    { id: "legacy-1", placementNodeId: "store-a", balance: "2" },
    { id: "legacy-2", placementNodeId: "store-b", balance: "3" },
  ];
  const query = defineInventoryLegacyQuery<LegacyStockRow>({
    queryId: "legacy-stock",
    /** Return one cursor-indexed page without exposing this storage shape to InventoryOnce. */
    readPage: ({ cursor, limit }) => {
      const start = cursor === undefined ? 0 : Number(cursor);
      const page = rows.slice(start, start + limit);
      const next = start + page.length;
      reads += 1;
      return Promise.resolve({
        rows: page,
        ...(next >= rows.length ? {} : { nextCursor: String(next) }),
      });
    },
  });
  return { query, readCount: () => reads };
}

describe("typed migration query/plugin, dry-run, apply, and compatibility reuse", () => {
  it("retains a fixed-size commitment across opening-set sizes and binds source identity", () => {
    const catalog = createTabletCatalog();
    /** Compile one opening source with a change confined to the first source row identity. */
    const compile = (size: number, firstSourceId: string) => defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "opening-binding",
        sourceSystem: "legacy-stock",
        cutoverAtEpochMs: time0,
        openingStock: Array.from({ length: size }, (_, index) => ({
          openingId: `open-${index}`,
          source: { sourceType: "stock", sourceId: index === 0 ? firstSourceId : `source-${index}` },
          position: { itemId: "item-a", placementNodeId: `aisle-${index}` },
          amount: stockAmount("1", "piece"),
        })),
      },
    });
    const small = compile(1, "source-0");
    const large = compile(160, "source-0");
    const changedSource = compile(160, "different-source-0");
    expect(small.events).toHaveLength(1);
    expect(large.events).toHaveLength(160);
    expect(changedSource.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(changedSource.events).toHaveLength(160);
    expect(small.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(large.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(large.planDigest).toBe(compile(160, "source-0").planDigest);
    expect(large.planDigest).not.toBe(changedSource.planDigest);
  });

  it("lets one source plugin derive both catalogue and opening facts from typed queries", async () => {
    const itemRows: readonly LegacyItemDefinitionRow[] = [
      { id: "legacy-item-a", unit: "piece" },
    ];
    const stockRows: readonly LegacyStockRow[] = [
      { id: "legacy-stock-a", placementNodeId: "store", balance: "4" },
    ];
    const itemQuery = defineInventoryLegacyQuery<LegacyItemDefinitionRow>({
      queryId: "legacy-item-definitions",
      /** Return the complete one-page item definition fixture. */
      readPage: () => Promise.resolve({ rows: itemRows }),
    });
    const stockQuery = defineInventoryLegacyQuery<LegacyStockRow>({
      queryId: "legacy-stock-for-source-plugin",
      /** Return the complete one-page stock fixture. */
      readPage: () => Promise.resolve({ rows: stockRows }),
    });
    const plugin = defineInventoryMigrationSourcePlugin({
      pluginId: "complete-legacy-source-v1",
      /** Reconstruct the native catalogue and opening declaration from the same typed reader. */
      createBundle: async (reader) => {
        const [legacyItems, legacyStock] = await Promise.all([
          reader.readAll(itemQuery),
          reader.readAll(stockQuery),
        ]);
        const legacyItem = legacyItems[0];
        if (legacyItem === undefined)
          throw new Error("Legacy item fixture disappeared.");
        const item = defineScalarInventoryItem({
          itemId: legacyItem.id,
          revisionId: `${legacyItem.id}-v1`,
          axisId: "pieces",
          unit: legacyItem.unit,
        });
        const catalog = defineInventoryCatalog({
          itemRevisions: [item],
          activeItemRevisionIds: { [item.itemId]: item.revisionId },
        });
        return {
          catalog,
          declaration: {
            migrationId: "complete-source-migration",
            sourceSystem: "complete-legacy-source",
            cutoverAtEpochMs: time0,
            openingStock: legacyStock.map((row) => ({
              openingId: row.id,
              position: {
                itemId: item.itemId,
                placementNodeId: row.placementNodeId,
              },
              amount: stockAmount(row.balance, legacyItem.unit),
              itemRevisionId: item.revisionId,
              source: { sourceType: stockQuery.queryId, sourceId: row.id },
            })),
          },
        };
      },
    });

    const compiled = await createInventoryMigrationPlanFromSourcePlugin({
      plugin,
    });
    expect(compiled.catalog.activeItem("legacy-item-a").revisionId).toBe(
      "legacy-item-a-v1"
    );
    expect(compiled.plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(compiled.plan.events).toHaveLength(1);
    const dryRunPositions = Object.values(
      dryRunInventoryMigration({
        catalog: compiled.catalog,
        plan: compiled.plan,
        targetWorld: await createInMemoryInventoryDurableStorage().readWorld(),
      }).resultWorld.projection.positions
    );
    expect(dryRunPositions).toHaveLength(1);
    expect(dryRunPositions[0]).toMatchObject({
      key: {
        itemId: "legacy-item-a",
        itemRevisionId: "legacy-item-a-v1",
        placementNodeId: "store",
      },
      measurements: {
        primary: { quantity: { amountMinor: 4, unit: "piece" } },
      },
    });
  });

  it("compiles disposition-only migrations without reading all item revisions", () => {
    const catalog = createTabletCatalog();
    /** Retain the real immutable definitions while counting item-revision array reads. */
    const itemRevisions = catalog.itemRevisions;
    /** Compilation with no physical facts has no reason to enumerate these definitions. */
    let fullItemRevisionReads = 0;
    Object.defineProperty(catalog, "itemRevisions", {
      /** Observe bulk access without changing the definitions supplied to the compiler. */
      get: () => { fullItemRevisionReads += 1; return itemRevisions; },
    });
    const disposition = inventoryMigrationSnapshotSupersededDisposition({
      dispositionId: "already-in-snapshot",
      source: { sourceType: "pending-workflow", sourceId: "pending-one" },
      snapshotAtEpochMs: time0,
      reason: "The accepted opening snapshot already accounts for this row.",
    });
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "disposition-only", sourceSystem: "accepted-snapshot",
        cutoverAtEpochMs: time0, openingStock: [], sourceDispositions: [disposition],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(plan.events).toEqual([]);
    expect(plan.sourceDispositions).toEqual([disposition]);
    expect(plan.diagnostics).toEqual([]);
    expect(fullItemRevisionReads).toBe(0);
  });

  it("retains snapshot-superseded rows without translating or resuming them", async () => {
    const catalog = createTabletCatalog();
    const disposition = inventoryMigrationSnapshotSupersededDisposition({
      dispositionId: "snapshot-superseded:pending:row-a",
      source: {
        sourceType: "InventoryStockPendingOp",
        sourceId: "row-a",
      },
      snapshotAtEpochMs: time0,
      reason: "Current opening snapshot supersedes this unresolved row.",
      evidence: {
        workflowState: "pending",
        itemId: "item-a",
        placementNodeId: "store",
        amount: -1,
        amountUnit: "piece",
      },
    });
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "snapshot-disposition-migration",
        sourceSystem: "legacy-snapshot",
        cutoverAtEpochMs: time0,
        openingStock: [
          {
            openingId: "opening-a",
            position: { itemId: "item-a", placementNodeId: "store" },
            amount: stockAmount("3", "piece"),
            itemRevisionId: "item-a-v2",
            source: { sourceType: "InventoryStock", sourceId: "stock-a" },
          },
        ],
        sourceDispositions: [disposition],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(plan.events).toHaveLength(1);
    expect(plan.sourceDispositions).toEqual([
      expect.objectContaining({
        dispositionId: "snapshot-superseded:pending:row-a",
        kind: InventoryMigrationSourceDispositionKind.SnapshotSupersededDoNotReplay,
        source: {
          sourceType: "InventoryStockPendingOp",
          sourceId: "row-a",
        },
      }),
    ]);
    expect(abstractMigrationState(plan).sourceDispositions).toEqual([
      expect.objectContaining({
        dispositionId: "snapshot-superseded:pending:row-a",
        kind: InventoryMigrationSourceDispositionKind.SnapshotSupersededDoNotReplay,
      }),
    ]);

    const samePhysicalWithoutDisposition = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "snapshot-disposition-migration",
        sourceSystem: "legacy-snapshot",
        cutoverAtEpochMs: time0,
        openingStock: [
          {
            openingId: "opening-a",
            position: { itemId: "item-a", placementNodeId: "store" },
            amount: stockAmount("3", "piece"),
            itemRevisionId: "item-a-v2",
            source: { sourceType: "InventoryStock", sourceId: "stock-a" },
          },
        ],
      },
    });
    expect(samePhysicalWithoutDisposition.planDigest).not.toBe(plan.planDigest);

    const storage = createInMemoryInventoryDurableStorage();
    const dryRun = await reviewMigrationForStorage(catalog, storage, plan);
    expect(abstractMigrationState(dryRun).sourceDispositions).toEqual(
      abstractMigrationState(plan).sourceDispositions
    );
    const world = await applyInventoryMigrationPlan({
      catalog,
      storage,
      plan,
      dryRun,
      clock: clockAt(time3),
    });
    expect(Object.values(world.projection.events)).toHaveLength(1);
    expect(abstractInventoryState(world)).toEqual(
      expect.objectContaining({ worldRevision: world.revision })
    );
    for (const event of Object.values(world.projection.events)) {
      expect(event.metadata?.migrationSource).not.toEqual(
        expect.objectContaining({ sourceId: "row-a" })
      );
    }
    const manifest = await storage.readMigrationManifest(plan.migrationId);
    expect(manifest).toMatchObject({
      state: InventoryMigrationManifestState.Completed,
      sourceDispositions: plan.sourceDispositions,
      operationIds: [plan.events[0]?.operationId],
    });
    expect(manifest?.plan).toBeUndefined();
    if (manifest === undefined)
      throw new Error("Completed migration manifest disappeared.");
    expect(abstractMigrationState(manifest).sourceDispositions).toEqual(
      abstractMigrationState(plan).sourceDispositions
    );
    expect(
      await resumeInventoryMigrationManifest(storage, plan.migrationId)
    ).toEqual(manifest);
  });

  it("reviews an empty ready migration at the same single revision durable apply publishes", async () => {
    const catalog = createTabletCatalog();
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "empty-ready-migration",
        sourceSystem: "empty-legacy-source",
        cutoverAtEpochMs: time0,
        openingStock: [],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(plan.events).toEqual([]);
    const targetWorld = await createInMemoryInventoryDurableStorage().readWorld();
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld });
    expect(dryRun.resultWorld.revision).toBe(targetWorld.revision + 1);
    expect(dryRun.resultWorld.projection).toEqual(targetWorld.projection);
  });

  it("blocks invalid or duplicate snapshot dispositions rather than guessing", () => {
    const catalog = createTabletCatalog();
    const disposition = inventoryMigrationSnapshotSupersededDisposition({
      dispositionId: "duplicate-row",
      source: { sourceType: "InventoryMutation", sourceId: "row-a" },
      snapshotAtEpochMs: time3,
      reason: "Wrong snapshot time for this migration.",
    });
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "invalid-disposition-migration",
        sourceSystem: "legacy-snapshot",
        cutoverAtEpochMs: time0,
        openingStock: [],
        sourceDispositions: [disposition, disposition],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Blocked);
    expect(plan.events).toEqual([]);
    expect(plan.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: InventoryMigrationDiagnosticSeverity.Error,
          source: { sourceType: "InventoryMutation", sourceId: "row-a" },
        }),
      ])
    );
  });

  it("reuses the same bounded typed query for migration and temporary compatibility reads", async () => {
    const catalog = createTabletCatalog();
    const source = createLegacyStockQuery();
    const plugin = defineInventoryMigrationPlugin({
      pluginId: "legacy-stock-v1",
      /** Translate typed legacy rows into side-effect-free opening facts. */
      createDeclaration: async (
        reader
      ): Promise<InventoryMigrationDeclaration> => {
        const rows = await reader.readAll(source.query);
        return {
          migrationId: "migration-1",
          sourceSystem: "legacy-test-store",
          cutoverAtEpochMs: time0,
          openingStock: rows.map((row) => ({
            openingId: row.id,
            position: { itemId: "item-a", placementNodeId: row.placementNodeId },
            amount: stockAmount(row.balance, "piece"),
            itemRevisionId: "item-a-v2",
            source: { sourceType: source.query.queryId, sourceId: row.id },
          })),
        };
      },
    });
    const plan = await createInventoryMigrationPlanFromPlugin({
      catalog,
      plugin,
      queryReadOptions: { pageSize: 1 },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(plan.events).toHaveLength(2);
    expect(plan.events[0]?.metadata).toMatchObject({
      migrationId: "migration-1",
      migrationSource: {
        sourceType: "legacy-stock",
        sourceId: "legacy-1",
      },
    });
    expect(source.readCount()).toBe(2);
    const storage = createInMemoryInventoryDurableStorage();
    const targetWorld = await storage.readWorld();
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld });
    expect(
      Object.values(dryRun.resultWorld.projection.positions)
        .map((row) => row.measurements.primary.quantity.amountMinor)
        .sort((left, right) => left - right)
    ).toEqual([2, 3]);
    expect(
      inventoryMigrationPositionsMatch({
        catalog,
        plan,
        targetWorld,
        expected: [
          {
            position: {
              itemId: "item-a",
              itemRevisionId: "item-a-v2",
              placementNodeId: "store-a",
            },
            measurements: scalarInventoryMeasurements(
              "pieces",
              parseQuantity("2", "piece")
            ),
          },
          {
            position: {
              itemId: "item-a",
              itemRevisionId: "item-a-v2",
              placementNodeId: "store-b",
            },
            measurements: scalarInventoryMeasurements(
              "pieces",
              parseQuantity("3", "piece")
            ),
          },
        ],
      })
    ).toBe(true);

    const compatibilityRows = await createInventoryLegacyQueryReader({
      pageSize: 1,
    }).readAll(source.query);
    expect(compatibilityRows).toHaveLength(2);
    expect(source.readCount()).toBe(4);

    const applied = await applyInventoryMigrationPlan({
      catalog,
      storage,
      plan,
      dryRun,
      clock: clockAt(time3),
    });
    expect(applied.projection.lastRecordSequence).toBe(2);
    const replayed = await applyInventoryMigrationPlan({
      catalog,
      storage,
      plan,
      dryRun,
      clock: clockAt(time3),
    });
    expect(replayed.revision).toBe(applied.revision);
  });

  it("blocks ambiguous declarations and broken paging instead of guessing or looping", async () => {
    const catalog = createTabletCatalog();
    const plugin = defineInventoryMigrationPlugin({
      pluginId: "ambiguous-legacy",
      /** Return one explicit blocking problem and no invented stock fact. */
      createDeclaration: () =>
        Promise.resolve({
          migrationId: "blocked-migration",
          sourceSystem: "legacy-test-store",
          cutoverAtEpochMs: time0,
          openingStock: [],
          diagnostics: [
            inventoryMigrationProblem(
              "One child row could mean a package or a separate stock position.",
              { sourceType: "legacy-child", sourceId: "child-1" },
              "Classify the physical meaning before migration."
            ),
          ],
        }),
    });
    const plan = await createInventoryMigrationPlanFromPlugin({
      catalog,
      plugin,
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Blocked);
    const blockedTarget =
      await createInMemoryInventoryDurableStorage().readWorld();
    expect(() =>
      dryRunInventoryMigration({
        catalog,
        plan,
        targetWorld: blockedTarget,
      })
    ).toThrow("Blocked inventory migration");

    const loopingQuery = defineInventoryLegacyQuery<LegacyStockRow>({
      queryId: "looping-query",
      /** Return the same cursor forever to prove the reader fails closed. */
      readPage: () => Promise.resolve({ rows: [], nextCursor: "same" }),
    });
    await expect(
      readAllInventoryLegacyQuery(loopingQuery, {
        pageSize: 1,
        maxPages: 3,
        maxRows: 3,
      })
    ).rejects.toThrow("repeated cursor");

    const oversizedPageQuery = defineInventoryLegacyQuery<LegacyStockRow>({
      queryId: "oversized-page-query",
      /** Deliberately ignore the requested limit to prove the reader owns its safety bound. */
      readPage: () =>
        Promise.resolve({
          rows: [
            { id: "row-1", placementNodeId: "store", balance: "1" },
            { id: "row-2", placementNodeId: "store", balance: "1" },
            { id: "row-3", placementNodeId: "store", balance: "1" },
            { id: "row-4", placementNodeId: "store", balance: "1" },
          ],
        }),
    });
    await expect(
      readAllInventoryLegacyQuery(oversizedPageQuery, {
        pageSize: 1,
        maxPages: 1,
        maxRows: 3,
      })
    ).rejects.toThrow("exceeded its 3-row safety bound");
  });

  it("blocks a combined graph failure before apply writes anything", () => {
    const catalog = createTabletCatalog();
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "migration-cycle",
        sourceSystem: "legacy-test-store",
        cutoverAtEpochMs: time0,
        openingStock: [],
        traceabilityChanges: [
          {
            changeId: "a-in-b",
            change: {
              action: InventoryTraceabilityRelationAction.Add,
              kind: InventoryTraceabilityRelationKind.Genealogy,
              from: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "a" },
              to: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "b" },
            },
            source: { sourceType: "legacy-edge", sourceId: "a-in-b" },
          },
          {
            changeId: "b-in-a",
            change: {
              action: InventoryTraceabilityRelationAction.Add,
              kind: InventoryTraceabilityRelationKind.Genealogy,
              from: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "b" },
              to: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "a" },
            },
            source: { sourceType: "legacy-edge", sourceId: "b-in-a" },
          },
        ],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Blocked);
    expect(plan.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "joint-semantic-conflict" }),
      ])
    );
  });

  it("keeps a whole migration invisible until publish and resumes from its frozen batch plan", async () => {
    const catalog = createTabletCatalog();
    const openingStock: InventoryMigrationDeclaration["openingStock"] = [
      {
        openingId: "first",
        position: { itemId: "item-a", placementNodeId: "store-a" },
        amount: stockAmount("2", "piece"),
        itemRevisionId: "item-a-v2",
        source: { sourceType: "legacy-stock", sourceId: "first" },
      },
      {
        openingId: "second",
        position: { itemId: "item-a", placementNodeId: "store-b" },
        amount: stockAmount("3", "piece"),
        itemRevisionId: "item-a-v2",
        source: { sourceType: "legacy-stock", sourceId: "second" },
      },
    ];
    const declaration: InventoryMigrationDeclaration = {
      migrationId: "migration-resume",
      sourceSystem: "legacy-test-store",
      cutoverAtEpochMs: time0,
      openingStock,
    };
    const plan = defineInventoryMigration({ catalog, declaration });
    let stoppedBeforePublish = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Fail after the complete batch is frozen/staged but before any migrated stock becomes visible. */
      failpoint: ({ stage, timing }) => {
        if (
          !stoppedBeforePublish &&
          stage === InventoryStorageWriteStage.MigrationPublishWorld &&
          timing === "before"
        ) {
          stoppedBeforePublish = true;
          throw new Error("Stop before migration publish.");
        }
      },
    });
    const baseWorld = await storage.readWorld();
    const dryRun = dryRunInventoryMigration({
      catalog,
      plan,
      targetWorld: baseWorld,
    });
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan,
        dryRun,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("Stop before migration publish");
    expect((await storage.readWorld()).revision).toBe(baseWorld.revision);
    const applyingManifest = await storage.readMigrationManifest(
      "migration-resume"
    );
    expect(applyingManifest).toMatchObject({
      state: InventoryMigrationManifestState.Applying,
      worldWritten: true,
      worldPublished: false,
      operationIds: [
        expect.stringContaining(":first"),
        expect.stringContaining(":second"),
      ],
    });
    expect(applyingManifest?.plan).toBeDefined();

    await resumeInventoryMigrationManifest(storage, "migration-resume");
    const resumed = await storage.readWorld();
    expect(resumed.revision).toBe(baseWorld.revision + 1);
    expect(Object.values(resumed.projection.positions)).toHaveLength(2);
    expect(
      await storage.readMigrationManifest("migration-resume")
    ).toMatchObject({
      state: InventoryMigrationManifestState.Completed,
      worldPublished: true,
      operationIds: [
        expect.stringContaining(":first"),
        expect.stringContaining(":second"),
      ],
    });

    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan,
        dryRun: { ...dryRun, baseRevision: dryRun.baseRevision + 1 },
        clock: clockAt(time3),
      })
    ).rejects.toThrow("different reviewed target base");
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan,
        dryRun: { ...dryRun, baseWorldRoot: `${dryRun.baseWorldRoot}-changed` },
        clock: clockAt(time3),
      })
    ).rejects.toThrow("different reviewed target base");

    const removedOpeningPlan = defineInventoryMigration({
      catalog,
      declaration: { ...declaration, openingStock: openingStock.slice(0, 1) },
    });
    const removedDryRun = dryRunInventoryMigration({
      catalog,
      plan: removedOpeningPlan,
      targetWorld: baseWorld,
    });
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan: removedOpeningPlan,
        dryRun: removedDryRun,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("changed whole plan");

    const addedOpeningPlan = defineInventoryMigration({
      catalog,
      declaration: {
        ...declaration,
        openingStock: [
          ...openingStock,
          {
            openingId: "third",
            position: { itemId: "item-a", placementNodeId: "store-c" },
            amount: stockAmount("1", "piece"),
            itemRevisionId: "item-a-v2",
            source: { sourceType: "legacy-stock", sourceId: "third" },
          },
        ],
      },
    });
    const addedDryRun = dryRunInventoryMigration({
      catalog,
      plan: addedOpeningPlan,
      targetWorld: baseWorld,
    });
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan: addedOpeningPlan,
        dryRun: addedDryRun,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("changed whole plan");
  });

  it.each(migrationStorageFailureCases)(
    "repairs one atomic migration cut after $timing $stage failure",
    async ({ stage, timing }) => {
      const catalog = createTabletCatalog();
      const plan = defineInventoryMigration({
        catalog,
        declaration: {
          migrationId: "migration-cutover-failpoint",
          sourceSystem: "legacy-cutover-test",
          cutoverAtEpochMs: time0,
          openingStock: [
            {
              openingId: "row-a",
              position: { itemId: "item-a", placementNodeId: "store-a" },
              amount: stockAmount("2", "piece"),
              itemRevisionId: "item-a-v2",
              source: { sourceType: "legacy-stock", sourceId: "row-a" },
            },
            {
              openingId: "row-b",
              position: { itemId: "item-a", placementNodeId: "store-b" },
              amount: stockAmount("3", "piece"),
              itemRevisionId: "item-a-v2",
              source: { sourceType: "legacy-stock", sourceId: "row-b" },
            },
          ],
        },
      });
      let failed = false;
      const storage = createInMemoryInventoryDurableStorage({
        /** Throw once on the exact migration write side named by this matrix row. */
        failpoint: (context) => {
          if (!failed && context.stage === stage && context.timing === timing) {
            failed = true;
            throw new Error(`Injected migration ${timing} ${stage} failure.`);
          }
        },
      });
      const baseWorld = await storage.readWorld();
      const dryRun = dryRunInventoryMigration({
        catalog,
        plan,
        targetWorld: baseWorld,
      });
      await expect(
        applyInventoryMigrationPlan({
          catalog,
          storage,
          plan,
          dryRun,
          clock: clockAt(time3),
        })
      ).rejects.toThrow("Injected migration");

      const worldAfterFailure = await storage.readWorld();
      const publishedBeforeFailureReturned = migrationFailurePublishesWorld({
        stage,
        timing,
      });
      expect(worldAfterFailure.revision).toBe(
        publishedBeforeFailureReturned ? 1 : 0
      );
      const manifestAfterFailure = await storage.readMigrationManifest(
        plan.migrationId
      );
      if (manifestAfterFailure === undefined) {
        expect(stage).toBe(InventoryStorageWriteStage.MigrationBegin);
        expect(timing).toBe("before");
        await applyInventoryMigrationPlan({
          catalog,
          storage,
          plan,
          dryRun,
          clock: clockAt(time3),
        });
      } else if (
        manifestAfterFailure.state === InventoryMigrationManifestState.Applying
      ) {
        await resumeInventoryMigrationManifest(storage, plan.migrationId);
      }

      const published = await storage.readWorld();
      expect(published.revision).toBe(1);
      expect(Object.values(published.projection.positions)).toHaveLength(2);
      expect(
        await storage.readMigrationManifest(plan.migrationId)
      ).toMatchObject({
        state: InventoryMigrationManifestState.Completed,
        worldWritten: true,
        worldPublished: true,
      });
      expect(
        (await storage.readMigrationManifest(plan.migrationId))?.plan
      ).toBeUndefined();
      await applyInventoryMigrationPlan({
        catalog,
        storage,
        plan,
        dryRun,
        clock: clockAt(time3),
      });
      expect((await storage.readWorld()).revision).toBe(1);
    }
  );

  it.each(migrationAbortFailureTimings)(
    "keeps an unpublished migration hidden and abortable after %s abort failure",
    async (timing) => {
      const catalog = createTabletCatalog();
      const plan = defineInventoryMigration({
        catalog,
        declaration: {
          migrationId: `migration-abort-${timing}`,
          sourceSystem: "legacy-abort-test",
          cutoverAtEpochMs: time0,
          openingStock: [
            {
              openingId: "row-one",
              position: { itemId: "item-a", placementNodeId: "store" },
              amount: stockAmount("1", "piece"),
              itemRevisionId: "item-a-v2",
              source: { sourceType: "legacy-stock", sourceId: "row-one" },
            },
          ],
        },
      });
      let stoppedAfterBegin = false;
      let stoppedAtAbort = false;
      const storage = createInMemoryInventoryDurableStorage({
        /** Leave the batch applying, then throw once on the selected abort side. */
        failpoint: (context) => {
          if (
            !stoppedAfterBegin &&
            context.stage === InventoryStorageWriteStage.MigrationBegin &&
            context.timing === "after"
          ) {
            stoppedAfterBegin = true;
            throw new Error("Stop migration after begin.");
          }
          if (
            !stoppedAtAbort &&
            context.stage === InventoryStorageWriteStage.MigrationAbort &&
            context.timing === timing
          ) {
            stoppedAtAbort = true;
            throw new Error(`Stop ${timing} migration abort.`);
          }
        },
      });
      const dryRun = await reviewMigrationForStorage(catalog, storage, plan);
      await expect(
        applyInventoryMigrationPlan({
          catalog,
          storage,
          plan,
          dryRun,
          clock: clockAt(time3),
        })
      ).rejects.toThrow("Stop migration after begin");

      await expect(
        storage.abortMigrationManifest(plan.migrationId)
      ).rejects.toThrow(`Stop ${timing} migration abort`);
      expect((await storage.readWorld()).revision).toBe(0);
      expect(
        (await storage.readMigrationManifest(plan.migrationId))?.state
      ).toBe(InventoryMigrationManifestState.Aborted);
      const aborted = await storage.abortMigrationManifest(plan.migrationId);
      expect(aborted.state).toBe(InventoryMigrationManifestState.Aborted);
      expect(aborted.plan).toBeUndefined();
      await expect(
        resumeInventoryMigrationManifest(storage, plan.migrationId)
      ).rejects.toThrow("cannot be resumed");
      expect((await storage.readWorld()).revision).toBe(0);
    }
  );

  it("blocks cross-row traceability conflicts during compilation and names the bad source row", () => {
    const catalog = createTabletCatalog();
    const from = { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "child" };
    const to = { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "parent" };
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "joint-conflict",
        sourceSystem: "legacy-graph",
        cutoverAtEpochMs: time0,
        openingStock: [],
        traceabilityChanges: [
          {
            changeId: "edge-one",
            change: {
              action: InventoryTraceabilityRelationAction.Add,
              kind: InventoryTraceabilityRelationKind.Association,
              from,
              to,
            },
            source: { sourceType: "legacy-edge", sourceId: "row-one" },
          },
          {
            changeId: "edge-two",
            change: {
              action: InventoryTraceabilityRelationAction.Add,
              kind: InventoryTraceabilityRelationKind.Association,
              from,
              to,
            },
            source: { sourceType: "legacy-edge", sourceId: "row-two" },
          },
        ],
      },
    });

    expect(plan.status).toBe(InventoryMigrationPlanStatus.Blocked);
    expect(plan.diagnostics).toContainEqual(
      expect.objectContaining({
        code: InventoryMigrationDiagnosticCode.JointSemanticConflict,
        source: { sourceType: "legacy-edge", sourceId: "row-two" },
      })
    );
  });

  it("checks the frozen plan digest and full target replay before the first migration write", async () => {
    const catalog = createTabletCatalog();
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "digest-plan",
        sourceSystem: "legacy-stock",
        cutoverAtEpochMs: time0,
        openingStock: [
          {
            openingId: "opening-one",
            position: { itemId: "item-a", placementNodeId: "store" },
            amount: stockAmount("1", "piece"),
            itemRevisionId: "item-a-v2",
            source: { sourceType: "legacy-stock", sourceId: "row-one" },
          },
        ],
      },
    });
    const changedPlan = {
      ...plan,
      events: plan.events.map((event) => ({
        ...event,
        sourceReference: "changed|after-review",
      })),
    };
    const storage = createInMemoryInventoryDurableStorage();
    const reviewedPlan = await reviewMigrationForStorage(
      catalog,
      storage,
      plan
    );
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan: changedPlan,
        dryRun: reviewedPlan,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("changed after compilation");
    expect((await storage.readWorld()).revision).toBe(0);
    expect(
      await storage.readOperation(plan.events[0]?.operationId ?? "missing")
    ).toBeUndefined();

    const changedDiagnosticsPlan: InventoryMigrationPlan = {
      ...plan,
      diagnostics: [
        {
          severity: InventoryMigrationDiagnosticSeverity.Warning,
          code: "review-note-changed",
          message:
            "This warning was added after the operator reviewed the plan.",
        },
      ],
    };
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan: changedDiagnosticsPlan,
        dryRun: reviewedPlan,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("changed after compilation");
    expect((await storage.readWorld()).revision).toBe(0);

    const graphPlan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "target-preflight",
        sourceSystem: "legacy-graph",
        cutoverAtEpochMs: time0,
        openingStock: [],
        traceabilityChanges: [
          {
            changeId: "same-edge",
            change: {
              action: InventoryTraceabilityRelationAction.Add,
              kind: InventoryTraceabilityRelationKind.Association,
              from: {
                kind: InventoryTraceabilityNodeKind.PlacementNode,
                id: "child",
              },
              to: {
                kind: InventoryTraceabilityNodeKind.PlacementNode,
                id: "parent",
              },
            },
            source: { sourceType: "legacy-edge", sourceId: "same-edge" },
          },
        ],
      },
    });
    const graphDryRun = await reviewMigrationForStorage(
      catalog,
      storage,
      graphPlan
    );
    const targetInventory = createTestInventory(storage, catalog);
    await targetInventory.traceability.associate({
      operationId: "native-edge",
      occurredAtEpochMs: time0,
      from: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "child" },
      to: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "parent" },
    });
    await expect(
      applyInventoryMigrationPlan({
        catalog,
        storage,
        plan: graphPlan,
        dryRun: graphDryRun,
        clock: clockAt(time3),
      })
    ).rejects.toThrow("changed after the reviewed dry-run");
    expect((await storage.readWorld()).revision).toBe(1);
    expect(
      await storage.readOperation(graphPlan.events[0]?.operationId ?? "missing")
    ).toBeUndefined();
  });
});

describe("migration catalogue commitments", () => {
  it("preserves an incremental catalogue chain through stock-only dry run and durable migration", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.catalog.publish({
      /** Establish the base retained catalogue through its ordinary public publisher. */
      operationId: "migration-base-catalogue",
      /** Initial catalogue exists before incremental publication and migration. */
      occurredAtEpochMs: time0,
    });
    const addedItem = defineScalarInventoryItem({
      /** A real new definition makes the first extension nonempty. */
      itemId: "before-migration",
      /** Immutable revision appended before migrating physical stock. */
      revisionId: "before-migration-v1",
      /** The added definition uses ordinary counted stock. */
      axisId: "pieces",
      /** Physical unit of the new definition. */
      unit: "piece",
    });
    const extended = await inventory.catalog.extend({
      /** Retain a genuine chained catalogue publication before the migration. */
      operationId: "migration-first-delta",
      /** Extension precedes the external stock cutover. */
      occurredAtEpochMs: time1,
      /** Append and activate one actual item definition. */
      extension: {
        /** New retained definition must produce an incremental delta event. */
        itemRevisions: [addedItem],
        /** Explicit first active selection for the new item. */
        activeItemRevisionIds: {
          /** Stable identity points to the newly published revision. */
          "before-migration": addedItem.revisionId,
        },
      },
    });
    expect(extended.published).toBe(true);
    /** Migration may deliberately materialize its complete reviewed target and catalogue. */
    const targetWorld = await storage.readWorld();
    const catalog = inventoryCatalogFromSnapshot(targetWorld.catalog);
    const commitment = targetWorld.catalogCommitment;
    expect(commitment).toBe(extended.event?.catalogDelta?.catalogRoot);
    // A flattened snapshot root would hide the regression unless the original root is truly chained.
    expect(commitment).not.toBe(inventoryCatalogRootFromSnapshot(targetWorld.catalog));
    const plan = defineInventoryMigration({
      /** Use exactly the already published definitions; this migration adds only physical stock. */
      catalog,
      /** One supported external opening with complete source provenance. */
      declaration: {
        /** Stable identity of this stock-only cutover. */
        migrationId: "stock-only-after-catalogue-delta",
        /** Synthetic external owner of the opening facts. */
        sourceSystem: "external-stock",
        /** Physical cut represented by the imported opening. */
        cutoverAtEpochMs: time2,
        /** No catalogue declaration accompanies this one opening row. */
        openingStock: [{
          /** Stable external opening identity. */
          openingId: "opening",
          /** Existing item and ordinary placement receive the external stock. */
          position: {
            /** Item already retained in the original fixture catalogue. */
            itemId: "item-a",
            /** Dedicated placement makes the imported quantity unambiguous. */
            placementNodeId: "migration-store",
          },
          /** Exact physical stock imported from the source row. */
          amount: stockAmount("2", "piece"),
          /** Freeze the already published item revision without introducing definitions. */
          itemRevisionId: "item-a-v2",
          /** Preserve the actual external-source identity used by migration replay. */
          source: {
            /** Logical source collection owning this opening. */
            sourceType: "stock",
            /** Stable source row identity. */
            sourceId: "opening",
          },
        }],
      },
    });
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    expect(plan.events).toHaveLength(1);
    const dryRun = dryRunInventoryMigration({
      /** Same immutable definitions as the durable target. */
      catalog,
      /** Review the exact translated opening that will be applied. */
      plan,
      /** Existing chained commitment is part of this reviewed target. */
      targetWorld,
    });
    expect(dryRun.resultWorld.catalog).toEqual(targetWorld.catalog);
    expect(dryRun.resultWorld.catalogCommitment).toBe(commitment);
    expect(dryRun.resultWorld.projection.lastRecordSequence).toBe(targetWorld.projection.lastRecordSequence + 1);
    /** Complete imported facts remain exact through preview, apply and later catalogue publication. */
    const importedPositions = [{
      /** The exact opening key must not move to the equal-unit predecessor revision. */
      key: {
        /** Stable item retained by the target catalogue. */
        itemId: "item-a",
        /** Exact revision authored by the opening. */
        itemRevisionId: "item-a-v2",
        /** Dedicated destination of this imported row. */
        placementNodeId: "migration-store",
      },
      /** Preserve every measurement, including unit and decimal scale. */
      measurements: {
        /** Primary physical quantity of the reviewed scalar item. */
        primary: {
          /** Axis retained by item-a-v2 in the fixture catalogue. */
          axisId: "pieces",
          /** Exact imported count. */
          quantity: parseQuantity("2", "piece"),
        },
        /** The scalar opening has no independent measurements. */
        independent: [],
      },
    }];
    expect(Object.values(dryRun.resultWorld.projection.positions)).toEqual(importedPositions);
    expect(await storage.readWorld()).toEqual(targetWorld);
    /** This complete valid catalogue changes only an active pointer that the operator did not review. */
    const unreviewedCatalog = defineInventoryCatalog({
      ...targetWorld.catalog,
      activeItemRevisionIds: { ...targetWorld.catalog.activeItemRevisionIds, "item-a": "item-a-v1" },
    });
    const beforeRejectedApply = storage.readSegmentedStockHead();
    const begin = vi.spyOn(storage, "beginMigrationManifest");
    await expect(applyInventoryMigrationPlan({
      catalog: unreviewedCatalog, storage, plan, dryRun, clock: clockAt(time3),
    })).rejects.toThrow("catalogue differs from the reviewed dry-run");
    expect(begin).not.toHaveBeenCalled();
    expect(await storage.readMigrationManifest(plan.migrationId)).toBeUndefined();
    for (const event of plan.events) expect(await storage.readOperation(event.operationId)).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(beforeRejectedApply);
    expect(await storage.readWorld()).toEqual(targetWorld);
    begin.mockRestore();
    const applied = await applyInventoryMigrationPlan({
      /** Stock-only application must retain the same immutable definition set. */
      catalog,
      /** Durable publisher whose migration root must match the dry run. */
      storage,
      /** Apply the exact ready plan already reviewed. */
      plan,
      /** Preserve the reviewed predecessor root and result commitment. */
      dryRun,
      /** Durable application occurs after the external cutover. */
      clock: clockAt(time3),
    });
    expect(applied.catalog).toEqual(targetWorld.catalog);
    expect(applied.catalogCommitment).toBe(commitment);
    expect(applied.catalogCommitment).toBe(dryRun.resultWorld.catalogCommitment);
    expect(storage.readSegmentedStockHead().catalogRoot).toBe(commitment);
    expect(applied.projection.lastRecordSequence).toBe(targetWorld.projection.lastRecordSequence + 1);
    expect(storage.readPositionSegment().positionsByPlacement("migration-store")).toEqual(importedPositions);
    const nextItem = defineScalarInventoryItem({
      /** Next real catalogue change tests the predecessor used after migration. */
      itemId: "after-migration",
      /** New immutable revision appended only after stock cutover finishes. */
      revisionId: "after-migration-v1",
      /** Keep the follow-up definition's measurements ordinary and valid. */
      axisId: "pieces",
      /** Physical unit of the newly added item. */
      unit: "piece",
    });
    const next = await inventory.catalog.extend({
      /** The next incremental publisher must continue the original chain. */
      operationId: "migration-next-delta",
      /** Catalogue change follows the stock-only migration. */
      occurredAtEpochMs: time3,
      /** Append and activate one supported new definition. */
      extension: {
        /** This nonempty declaration guarantees a new delta event. */
        itemRevisions: [nextItem],
        /** Select the first active definition for the new stable identity. */
        activeItemRevisionIds: {
          /** Link the new item to its published revision. */
          "after-migration": nextItem.revisionId,
        },
      },
    });
    expect(next.published).toBe(true);
    expect(next.event?.catalogDelta?.baseCatalogRoot).toBe(commitment);
    const completed = await storage.readWorld();
    expect(completed.catalogCommitment).toBe(next.event?.catalogDelta?.catalogRoot);
    expect(storage.readSegmentedStockHead().catalogRoot).toBe(completed.catalogCommitment);
    expect(completed.projection.lastRecordSequence).toBe(applied.projection.lastRecordSequence + 1);
    expect(storage.readPositionSegment().positionsByPlacement("migration-store")).toEqual(importedPositions);
  });
});

describe("migration operation namespace", () => {
  it("rejects a migration opening owned by a completed eventless catalogue extension", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    await inventory.catalog.publish({ operationId: "namespace-base", occurredAtEpochMs: time0 });
    /** Compile both rejected and valid plans through the real external-source migration producer. */
    const compile = (migrationId: string) => defineInventoryMigration({
      catalog,
      declaration: {
        migrationId, sourceSystem: "external-stock", cutoverAtEpochMs: time2,
        openingStock: [{
          openingId: "opening", position: { itemId: "item-a", placementNodeId: "migration-store" },
          amount: stockAmount("2", "piece"), itemRevisionId: "item-a-v2",
          source: { sourceType: "stock", sourceId: "opening" },
        }],
      },
    });
    const plan = compile("colliding-catalogue-extension");
    expect(plan.status).toBe(InventoryMigrationPlanStatus.Ready);
    const opening = plan.events[0];
    if (opening === undefined) throw new Error("Expected one genuine migration opening.");
    const noOp = await inventory.catalog.extend({
      operationId: opening.operationId, occurredAtEpochMs: time1, extension: {},
    });
    expect(noOp.published).toBe(false);
    expect(noOp.event).toBeUndefined();
    const retained = await storage.readOperation(opening.operationId);
    expect(retained?.receipt).toEqual(noOp.receipt);
    expect(retained?.event).toBeUndefined();
    const beforeWorld = await storage.readWorld();
    const beforeHead = storage.readSegmentedStockHead();
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld: beforeWorld });
    await expect(applyInventoryMigrationPlan({ catalog, storage, plan, dryRun, clock: clockAt(time3) }))
      .rejects.toThrow("already retained");
    expect(await storage.readMigrationManifest(plan.migrationId)).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(beforeHead);
    expect(await storage.readWorld()).toEqual(beforeWorld);
    expect(await storage.readOperation(opening.operationId)).toEqual(retained);
    /** A distinct migration still publishes; its completed manifest retains ordinary exact replay. */
    const valid = compile("available-catalogue-extension");
    const validDryRun = dryRunInventoryMigration({ catalog, plan: valid, targetWorld: beforeWorld });
    const begin = vi.spyOn(storage, "beginMigrationManifest");
    const published = await applyInventoryMigrationPlan({
      catalog, storage, plan: valid, dryRun: validDryRun, clock: clockAt(time3),
    });
    const manifest = await storage.readMigrationManifest(valid.migrationId);
    const admittedInput = begin.mock.calls[0]?.[0];
    if (admittedInput === undefined || manifest === undefined) throw new Error("Expected an actual published migration manifest.");
    expect(manifest.state).toBe(InventoryMigrationManifestState.Completed);
    expect(await storage.beginMigrationManifest(admittedInput)).toEqual({ manifest, created: false });
    expect(await resumeInventoryMigrationManifest(storage, valid.migrationId)).toEqual(manifest);
    expect(await storage.readWorld()).toEqual(published);
    expect(await storage.readOperation(opening.operationId)).toEqual(retained);
    expect(Object.values(published.projection.positions)).toEqual([{
      /** The valid opening publishes at its authored item revision and placement. */
      key: {
        /** Preserve the imported stable item identity. */
        itemId: "item-a",
        /** Equal units on another revision must not hide a changed opening. */
        itemRevisionId: "item-a-v2",
        /** Preserve the migration's exact destination. */
        placementNodeId: "migration-store",
      },
      /** Compare the entire measurement vector without losing unit or scale. */
      measurements: {
        /** The authored revision measures these two pieces on its primary axis. */
        primary: {
          /** Exact primary axis retained by item-a-v2. */
          axisId: "pieces",
          /** Exact quantity authored by the opening. */
          quantity: parseQuantity("2", "piece"),
        },
        /** This scalar opening has no independent dimensions. */
        independent: [],
      },
    }]);
    begin.mockRestore();
  });
});


/** Retry identity remains complete after the large durable plan is compacted. */
describe("reviewed catalogue identity across migration retries", () => {
  it.each([false, true])("rejects changed catalogue and reviewed result before resuming (applying=%s)", async (applying) => {
    const catalog = createTabletCatalog();
    const alternate = defineInventoryCatalog({
      itemRevisions: catalog.itemRevisions, packagingRevisions: catalog.packagingRevisions,
      activeItemRevisionIds: { "item-a": "item-a-v1" },
    });
    /** A supported failpoint leaves the real first batch ready for planner-free repair. */
    let stop = applying;
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: ({ stage, timing }) => {
        if (stop && stage === InventoryStorageWriteStage.MigrationPublishWorld && timing === "before") {
          stop = false;
          throw new Error("Pause reviewed catalogue migration.");
        }
      },
    });
    const plan = defineInventoryMigration({ catalog, declaration: {
      migrationId: "reviewed-catalogue-retry", sourceSystem: "reviewed-source", cutoverAtEpochMs: time0,
      openingStock: [{ openingId: "opening", position: { itemId: "item-a", placementNodeId: "store" },
        itemRevisionId: "item-a-v2", amount: stockAmount("2", "piece"),
        source: { sourceType: "stock", sourceId: "opening" } }],
    } });
    const targetWorld = await storage.readWorld();
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld });
    const alternateDryRun = dryRunInventoryMigration({ catalog: alternate, plan, targetWorld });
    const first = applyInventoryMigrationPlan({ catalog, storage, plan, dryRun, clock: clockAt(time1) });
    if (applying) await expect(first).rejects.toThrow("Pause reviewed catalogue migration");
    else await first;
    /** Establish the actual retained lifecycle before either changed-catalogue retry. */
    const manifest = await storage.readMigrationManifest(plan.migrationId);
    /** The paused manifest must still expose precisely the original target world. */
    const world = await storage.readWorld();
    expect(manifest?.state).toBe(applying
      ? InventoryMigrationManifestState.Applying : InventoryMigrationManifestState.Completed);
    if (applying) expect(world).toEqual(targetWorld);
    await expect(applyInventoryMigrationPlan({ catalog: alternate, storage, plan, dryRun, clock: clockAt(time2) }))
      .rejects.toThrow("catalogue differs from the reviewed dry-run");
    expect(await storage.readMigrationManifest(plan.migrationId)).toEqual(manifest);
    expect(await storage.readWorld()).toEqual(world);
    await expect(applyInventoryMigrationPlan({ catalog: alternate, storage, plan, dryRun: alternateDryRun, clock: clockAt(time2) }))
      .rejects.toThrow("changed reviewed catalogue");
    expect(await storage.readMigrationManifest(plan.migrationId)).toEqual(manifest);
    expect(await storage.readWorld()).toEqual(world);
    const completed = await applyInventoryMigrationPlan({ catalog, storage, plan, dryRun, clock: clockAt(time3) });
    expect(completed.catalog).toEqual(dryRun.resultWorld.catalog);
    expect(completed.catalogCommitment).toBe(dryRun.resultWorld.catalogCommitment);
    expect(await applyInventoryMigrationPlan({ catalog, storage, plan, dryRun, clock: clockAt(time3) })).toEqual(completed);
    /** Compaction removes the completed plan, while retaining the durable migration identity. */
    const replayedManifest = await storage.readMigrationManifest(plan.migrationId);
    expect(replayedManifest?.state).toBe(InventoryMigrationManifestState.Completed);
    expect(replayedManifest?.plan).toBeUndefined();
  });

  it("rejects the losing valid catalogue at the shared concurrent begin owner", async () => {
    const catalog = createTabletCatalog();
    const alternate = defineInventoryCatalog({
      itemRevisions: catalog.itemRevisions, packagingRevisions: catalog.packagingRevisions,
      activeItemRevisionIds: { "item-a": "item-a-v1" },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const targetWorld = await storage.readWorld();
    const plan = defineInventoryMigration({ catalog, declaration: {
      migrationId: "concurrent-reviewed-catalogue", sourceSystem: "reviewed-source", cutoverAtEpochMs: time0,
      openingStock: [{ openingId: "opening", position: { itemId: "item-a", placementNodeId: "store" },
        itemRevisionId: "item-a-v2", amount: stockAmount("2", "piece"),
        source: { sourceType: "stock", sourceId: "opening" } }],
    } });
    const dryRun = dryRunInventoryMigration({ catalog, plan, targetWorld });
    const alternateDryRun = dryRunInventoryMigration({ catalog: alternate, plan, targetWorld });
    /** Both public attempts capture the same base before either freezes the manifest. */
    let releaseBoth = (): void => {};
    const bothReached = new Promise<void>((resolve) => { releaseBoth = resolve; });
    /** The original reviewed catalogue deterministically wins the real adapter begin lock. */
    let releaseWinner = (): void => {};
    const winnerFrozen = new Promise<void>((resolve) => { releaseWinner = resolve; });
    /** Count actual Begin entries before either apply attempt can legitimately settle. */
    let reached = 0;
    /** Both actual roots must identify the reviewed winner and loser before either waits. */
    const reachedCatalogRoots: string[] = [];
    /** Preserve the real adapter admission and changed-intent checks. */
    const original = storage.beginMigrationManifest.bind(storage);
    /** Validate the two reviewed roots before allowing the deterministic winner to freeze. */
    const begin = vi.spyOn(storage, "beginMigrationManifest").mockImplementation(async (input) => {
      reachedCatalogRoots.push(input.plan.catalogRoot);
      reached += 1;
      if (reached === 2) releaseBoth();
      await bothReached;
      if (reachedCatalogRoots.length !== 2 || new Set(reachedCatalogRoots).size !== 2 ||
          !reachedCatalogRoots.includes(dryRun.resultWorld.catalog.digest) ||
          !reachedCatalogRoots.includes(alternateDryRun.resultWorld.catalog.digest)) {
        throw new Error("Concurrent migration Begin did not present the two reviewed catalogue roots.");
      }
      if (input.plan.catalogRoot === dryRun.resultWorld.catalog.digest) {
        try { return await original(input); } finally { releaseWinner(); }
      }
      await winnerFrozen;
      return original(input);
    });
    /** Retain both real attempts so cleanup can drain a peer even after early validation failure. */
    const attempts: [ReturnType<typeof applyInventoryMigrationPlan>, ReturnType<typeof applyInventoryMigrationPlan>] = [
      applyInventoryMigrationPlan({
        /** This reviewed catalogue deterministically owns the first real Begin. */
        catalog,
        /** Both attempts use the same durable manifest authority. */
        storage,
        /** Preserve the single genuine migration identity under contention. */
        plan,
        /** The winner uses the dry-run reviewed for its original catalogue. */
        dryRun,
        /** Give both attempts the same accepted durable record time. */
        clock: clockAt(time1),
      }),
      applyInventoryMigrationPlan({
        /** A different but valid reviewed catalogue must lose at the shared Begin owner. */
        catalog: alternate,
        /** The loser shares the winner's manifest identity and durable store. */
        storage,
        /** Keep physical intent fixed while the reviewed catalogue differs. */
        plan,
        /** The alternate dry-run is valid for this second catalogue. */
        dryRun: alternateDryRun,
        /** Time does not decide which catalogue wins the Begin gate. */
        clock: clockAt(time1),
      }),
    ];
    try {
      await Promise.race([
        bothReached,
        ...attempts.map(
          /** Preserve an early rejection so finally releases and drains the blocked peer. */
          (attempt) => attempt.then(
            /** Unexpected early success also cannot leave the other attempt waiting at Begin. */
            () => {
              if (reached < 2) throw new Error("Migration settled before both attempts reached Begin.");
            },
          ),
        ),
      ]);
      /** Preserve the deterministic original-catalogue winner and alternate-catalogue loser order. */
      const [winner, loser] = await Promise.allSettled(attempts);
      expect(winner.status).toBe("fulfilled");
      expect(loser.status).toBe("rejected");
      if (loser.status !== "rejected") throw new Error("Changed reviewed catalogue won the same migration identity.");
      expect(String(loser.reason)).toContain("changed reviewed catalogue");
      expect((await storage.readWorld()).catalog).toEqual(dryRun.resultWorld.catalog);
      expect((await storage.readMigrationManifest(plan.migrationId))?.state).toBe(InventoryMigrationManifestState.Completed);
    } finally {
      releaseBoth();
      releaseWinner();
      // Keep the adapter gate installed until every started attempt has stopped using it.
      await Promise.allSettled(attempts);
      begin.mockRestore();
    }
  });
});
