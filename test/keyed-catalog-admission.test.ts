import { describe, expect, it, vi } from "vitest";
import { inventoryCatalogExtensionDigest } from "../src/catalog.js";
import {
  InventoryCollectionMemberKind,
  InventoryCompositionOutputAmountKind,
  InventoryCompositionOutputLotPolicy,
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryComposition,
  defineInventoryTransformation,
  defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  parseQuantity,
  scalarInventoryMeasurements,
  type InventoryCatalog,
  type InventoryCollectionDefinitionRevision,
  type InventoryCompositionDefinitionRevision,
  type InventoryItemDefinitionRevision,
  type InventoryPackagingDefinitionRevision,
  type InventoryTransformationDefinitionRevision,
} from "../src/index.js";
import {
  INVENTORY_EMPTY_CATALOG_ROOT,
  advanceInventoryCatalogRoot,
  inventoryCatalogKeyIdentity,
  inventoryCatalogRecordDigest,
  prepareInventoryCatalogDelta,
} from "../src/keyed-catalog-admission.js";
import { prepareInventoryCatalogLookup } from "../src/catalog-lookup.js";
import { createInMemoryInventoryDurableStorage, prepareInventoryScopedCatalog } from "../src/storage-api.js";
import {
  InventoryCatalogQueryIndex,
  InventoryCatalogRecordKind,
  InventoryCatalogRevisionConflictError,
  type InventoryCatalogKey,
  type InventoryCatalogKeyedReader,
  type InventoryCatalogPointerRecordContent,
  type InventoryCatalogRecord,
  type InventoryCatalogRecordContent,
  type InventoryCatalogTransformationRecordContent,
  type QueryInventoryCatalogRecordsInput,
} from "../src/keyed-catalog-contract.js";

/** Retained committed rows exposed only through the exact keyed reader contract. */
interface KeyedCatalogFixture {
  /** Captured commitment for every read in this fixture. */
  readonly catalogRoot: string;
  /** Retained typed rows; admission must not publish into this map. */
  readonly records: ReadonlyMap<string, InventoryCatalogRecord>;
  /** Actual exact keys requested by the admission helper. */
  readonly readKeys: InventoryCatalogKey[];
  /** Exact ordered reads, without any complete catalogue or relationship query capability. */
  readonly reader: Pick<InventoryCatalogKeyedReader, "readInventoryCatalogRecords">;
}

/** Attach the public row commitment to a typed normalized record. */
function committedRecord(content: InventoryCatalogRecordContent): InventoryCatalogRecord {
  return { ...content, digest: inventoryCatalogRecordDigest(content) };
}

/** Convert a complete canonically validated fixture into independently retained keyed rows. */
function keyedCatalogFixture(catalog: Pick<InventoryCatalog,
  "itemRevisions" | "packagingRevisions" | "compositionRevisions" | "transformationRevisions" |
  "collectionRevisions" | "fungibilityRevisions" | "activeItemRevisionIds" |
  "activeCompositionRevisionIds" | "activeTransformationRevisionIds" |
  "activeCollectionRevisionIds" | "activeFungibilityRevisionIds"
>): KeyedCatalogFixture {
  /** Only these fixture records exist in the persistent view. */
  const records = new Map<string, InventoryCatalogRecord>();
  /** Every exact read is retained so unrelated-key access remains observable. */
  const readKeys: InventoryCatalogKey[] = [];
  /** Resolve transformation item identities from the retained data without requiring catalogue lookup methods. */
  const itemIdsByRevisionId = new Map<string, string>();
  /** Store a complete typed fixture row under its exact family identity. */
  const add = (content: InventoryCatalogRecordContent): void => {
    records.set(inventoryCatalogKeyIdentity(content), committedRecord(content));
  };
  for (const definition of catalog.itemRevisions) {
    itemIdsByRevisionId.set(definition.revisionId, definition.itemId);
    add({ kind: InventoryCatalogRecordKind.ItemRevision, id: definition.revisionId, definition });
  }
  /** Require each transformation reference to resolve within this complete typed fixture. */
  const itemIdForRevision = (revisionId: string): string => {
    const itemId = itemIdsByRevisionId.get(revisionId);
    if (itemId === undefined) throw new Error("Fixture transformation references a missing item revision.");
    return itemId;
  };
  for (const definition of catalog.packagingRevisions) {
    add({ kind: InventoryCatalogRecordKind.PackagingRevision, id: definition.revisionId, definition });
  }
  for (const definition of catalog.compositionRevisions) {
    add({ kind: InventoryCatalogRecordKind.CompositionRevision, id: definition.revisionId, definition });
    add({
      kind: InventoryCatalogRecordKind.SourceComposition,
      id: definition.sourcePackagingRevisionId,
      revisionId: definition.revisionId,
    });
  }
  for (const definition of catalog.transformationRevisions) {
    /** Stable identities are resolved once from this complete canonical fixture. */
    const itemIds = new Set<string>();
    for (const line of definition.inputs) itemIds.add(itemIdForRevision(line.itemRevisionId));
    for (const line of definition.outputs) itemIds.add(itemIdForRevision(line.itemRevisionId));
    add({
      kind: InventoryCatalogRecordKind.TransformationRevision, id: definition.revisionId, definition,
      itemIds: [...itemIds].sort(),
    });
  }
  for (const definition of catalog.collectionRevisions) {
    add({ kind: InventoryCatalogRecordKind.CollectionRevision, id: definition.revisionId, definition });
  }
  for (const definition of catalog.fungibilityRevisions) {
    add({ kind: InventoryCatalogRecordKind.FungibilityRevision, id: definition.revisionId, definition });
  }
  /** Preserve each complete catalogue's explicit current entity pointers. */
  const addPointers = (
    kind: InventoryCatalogPointerRecordContent["kind"],
    pointers: Readonly<Record<string, string>>,
  ): void => {
    for (const [id, revisionId] of Object.entries(pointers)) add({ kind, id, revisionId });
  };
  addPointers(InventoryCatalogRecordKind.ActiveItem, catalog.activeItemRevisionIds);
  addPointers(InventoryCatalogRecordKind.ActiveComposition, catalog.activeCompositionRevisionIds);
  addPointers(InventoryCatalogRecordKind.ActiveTransformation, catalog.activeTransformationRevisionIds);
  addPointers(InventoryCatalogRecordKind.ActiveCollection, catalog.activeCollectionRevisionIds);
  addPointers(InventoryCatalogRecordKind.ActiveFungibility, catalog.activeFungibilityRevisionIds);
  const catalogRoot = advanceInventoryCatalogRoot({
    catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT,
    records: [...records.values()],
  });
  return {
    catalogRoot,
    records,
    readKeys,
    reader: {
      /** Read exactly the requested committed rows at one captured root. */
      readInventoryCatalogRecords(input) {
        if (input.catalogRoot !== catalogRoot) {
          throw new InventoryCatalogRevisionConflictError(input.catalogRoot, catalogRoot);
        }
        readKeys.push(...input.keys);
        return input.keys.map((key) => records.get(inventoryCatalogKeyIdentity(key)));
      },
    },
  };
}

/** Build the ordinary scalar pieces used by the bounded catalogue fixtures. */
function pieceItem(itemId: string, revisionId: string): InventoryItemDefinitionRevision {
  return defineScalarInventoryItem({ itemId, revisionId, axisId: "pieces", unit: "piece" });
}

/** Show row or key family identities independently of their opaque encoded storage keys. */
function recordNames(records: readonly InventoryCatalogKey[]): string[] {
  return records.map((record) => record.kind + ":" + record.id).sort();
}

/** Inputs for one valid heterogeneous package-output composition. */
interface PackageCompositionInput {
  /** Stable composition identity. */
  readonly compositionId: string;
  /** Exact immutable composition revision. */
  readonly revisionId: string;
  /** Source package opened by this definition. */
  readonly source: InventoryPackagingDefinitionRevision;
  /** Package produced for a different item. */
  readonly output: InventoryPackagingDefinitionRevision;
  /** Exact items required to validate source and output packages. */
  readonly itemRevisions: readonly InventoryItemDefinitionRevision[];
}

/** Normalize one valid package-output edge using the existing semantic owner. */
function packageComposition({
  compositionId, revisionId, source, output, itemRevisions,
}: PackageCompositionInput): InventoryCompositionDefinitionRevision {
  return defineInventoryComposition({
    definition: {
      compositionId,
      revisionId,
      sourcePackagingRevisionId: source.revisionId,
      outputs: [{
        outputId: "output",
        itemRevisionId: output.itemRevisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.None,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Package,
          packagingRevisionId: output.revisionId,
          packageCount: 1,
        },
      }],
    },
    itemRevisions,
    packagingRevisions: [source, output],
  });
}

/** Retained package edges include an inactive revision that still owns its source. */
function compositionFixture() {
  const a = pieceItem("kit-a", "kit-a-v1");
  const b = pieceItem("kit-b", "kit-b-v1");
  const c = pieceItem("kit-c", "kit-c-v1");
  const itemRevisions = [a, b, c];
  const packageA = defineScalarInventoryPackaging({
    revisionId: "package-a", item: a, packageUnit: "pack", contains: "1",
  });
  const packageB = defineScalarInventoryPackaging({
    revisionId: "package-b", item: b, packageUnit: "pack", contains: "1",
  });
  const packageC = defineScalarInventoryPackaging({
    revisionId: "package-c", item: c, packageUnit: "pack", contains: "1",
  });
  const inactive = packageComposition({
    compositionId: "kit-open", revisionId: "kit-open-v1",
    source: packageA, output: packageB, itemRevisions,
  });
  const active = packageComposition({
    compositionId: "kit-open", revisionId: "kit-open-v2",
    source: packageC, output: packageB, itemRevisions,
  });
  const catalog = defineInventoryCatalog({
    itemRevisions,
    activeItemRevisionIds: { "kit-a": a.revisionId, "kit-b": b.revisionId, "kit-c": c.revisionId },
    packagingRevisions: [packageA, packageB, packageC],
    compositionRevisions: [inactive, active],
    activeCompositionRevisionIds: { "kit-open": active.revisionId },
  });
  return { catalog, packageA, packageB, inactive, fixture: keyedCatalogFixture(catalog) };
}


/** A committed exact reader with materialized per-identity relationship buckets. */
interface LookupCatalogFixture extends KeyedCatalogFixture {
  /** Actual bounded page requests made while preparing the selected lookup. */
  readonly queryCalls: QueryInventoryCatalogRecordsInput[];
  /** Complete keyed storage contract, without any full-catalogue capability. */
  readonly reader: InventoryCatalogKeyedReader;
}

/** Seed actual fixture indexes once; each later query reads only its requested bucket. */
function lookupCatalogFixture(catalog: InventoryCatalog): LookupCatalogFixture {
  const exact = keyedCatalogFixture(catalog);
  /** Typed immutable records grouped by their exact relationship owner. */
  const buckets = new Map<string, InventoryCatalogRecord[]>();
  /** Page inputs retained independently from the reader's caller-owned arrays. */
  const queryCalls: QueryInventoryCatalogRecordsInput[] = [];
  /** Retrieve one already-seeded row; absence here is a test fixture setup error. */
  const record = (kind: InventoryCatalogRecordKind, id: string): InventoryCatalogRecord => {
    const retained = exact.records.get(inventoryCatalogKeyIdentity({ kind, id }));
    if (retained === undefined) throw new Error("Missing keyed fixture record " + kind + ":" + id);
    return retained;
  };
  /** Add one committed revision to a single prebuilt relationship bucket. */
  const add = (index: InventoryCatalogQueryIndex, id: string, retained: InventoryCatalogRecord): void => {
    const identity = JSON.stringify([index, id]);
    const entries = buckets.get(identity) ?? [];
    entries.push(retained);
    buckets.set(identity, entries);
  };
  for (const item of catalog.itemRevisions) {
    add(InventoryCatalogQueryIndex.ItemRevisionsByItem, item.itemId,
      record(InventoryCatalogRecordKind.ItemRevision, item.revisionId));
  }
  for (const packaging of catalog.packagingRevisions) {
    add(InventoryCatalogQueryIndex.PackagingByItemRevision, packaging.itemRevisionId,
      record(InventoryCatalogRecordKind.PackagingRevision, packaging.revisionId));
  }
  for (const transformation of catalog.transformationRevisions) {
    const retained = record(InventoryCatalogRecordKind.TransformationRevision, transformation.revisionId);
    if (retained.kind !== InventoryCatalogRecordKind.TransformationRevision) {
      throw new Error("Transformation fixture selected a different record family.");
    }
    const inputs = new Set(transformation.inputs.map((line) => line.itemRevisionId));
    const outputs = new Set(transformation.outputs.map((line) => line.itemRevisionId));
    for (const revisionId of inputs) {
      add(InventoryCatalogQueryIndex.TransformationsFromRevision, revisionId, retained);
    }
    for (const revisionId of outputs) {
      add(InventoryCatalogQueryIndex.TransformationsToRevision, revisionId, retained);
    }
    for (const itemId of retained.itemIds) add(InventoryCatalogQueryIndex.TransformationsForItem, itemId, retained);
  }
  for (const entries of buckets.values()) {
    entries.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  }
  return {
    ...exact,
    queryCalls,
    reader: {
      ...exact.reader,
      /** Return one record per page so small selected buckets exercise real continuation. */
      queryInventoryCatalogRecords(input) {
        if (input.catalogRoot !== exact.catalogRoot) {
          throw new InventoryCatalogRevisionConflictError(input.catalogRoot, exact.catalogRoot);
        }
        queryCalls.push({ ...input });
        const entries = buckets.get(JSON.stringify([input.index, input.id])) ?? [];
        const after = input.afterRevisionId;
        const remaining = after === undefined ? entries : entries.filter((entry) => entry.id > after);
        const records = remaining.slice(0, Math.min(input.limit, 1));
        const last = records.at(-1);
        return {
          records,
          ...(last !== undefined && remaining.length > records.length
            ? { nextAfterRevisionId: last.id }
            : {}),
        };
      },
    },
  };
}

/** Inputs for one normalized transformation used by selected relationship queries. */
interface LookupTransformationInput {
  /** Stable transformation identity shared by its retained revisions. */
  readonly transformationId: string;
  /** Exact immutable transformation revision. */
  readonly revisionId: string;
  /** Exact source form consumed by the definition. */
  readonly from: InventoryItemDefinitionRevision;
  /** Exact destination form produced by the definition. */
  readonly to: InventoryItemDefinitionRevision;
  /** Output quantity distinguishes historical and active recipes. */
  readonly outputQuantity: string;
}

/** Build an ordinary measured transformation through the existing normalizer. */
function lookupTransformation({
  transformationId, revisionId, from, to, outputQuantity,
}: LookupTransformationInput): InventoryTransformationDefinitionRevision {
  return defineInventoryTransformation({
    definition: {
      transformationId,
      revisionId,
      inputs: [{
        lineId: "source", itemRevisionId: from.revisionId,
        amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
      }],
      outputs: [{
        lineId: "destination", itemRevisionId: to.revisionId,
        amount: scalarInventoryMeasurements("pieces", parseQuantity(outputQuantity, "piece")),
      }],
    },
    itemRevisions: [from, to],
  });
}

describe("keyed catalogue admission", () => {
  it("normalizes repeated items before direct immutable catalogue extension", () => {
    /** One correctly typed declaration retains its original unordered dimension sequence. */
    const declared: InventoryItemDefinitionRevision = {
      ...pieceItem("direct-repeat", "direct-repeat-v1"),
      qualifiedDimensions: [
        { dimensionId: "z", description: "Last dimension." },
        { dimensionId: "a", description: "First dimension." },
      ],
    };
    const catalog = defineInventoryCatalog({
      itemRevisions: [declared], activeItemRevisionIds: { [declared.itemId]: declared.revisionId },
    });
    const retained = catalog.itemRevision(declared.revisionId);
    expect(retained.qualifiedDimensions).toEqual([
      { dimensionId: "a", description: "First dimension." },
      { dimensionId: "z", description: "Last dimension." },
    ]);
    expect(extendInventoryCatalog({ catalog, itemRevisions: [declared] })).toBe(catalog);
    const packaging = defineScalarInventoryPackaging({
      item: declared, revisionId: "direct-repeat-box", packageUnit: "box", contains: "10",
    });
    const extended = extendInventoryCatalog({
      catalog, itemRevisions: [declared], packagingRevisions: [packaging],
    });
    expect(extended.itemRevision(declared.revisionId)).toEqual(retained);
    expect(extended.packagingRevision(packaging.revisionId)).toEqual(packaging);
    expect(catalog.packagingRevisions).toEqual([]);
    expect(extendInventoryCatalog({
      catalog: extended, itemRevisions: [declared], packagingRevisions: [packaging],
    })).toBe(extended);
    for (const dimension of [
      { dimensionId: "a", description: "Changed description." },
      { dimensionId: "different", description: "First dimension." },
    ]) {
      expect(() => extendInventoryCatalog({
        catalog: extended, itemRevisions: [{ ...declared, qualifiedDimensions: [
          { dimensionId: "z", description: "Last dimension." }, dimension,
        ] }],
      })).toThrow("cannot be redefined");
    }
    expect(extended.itemRevision(declared.revisionId)).toEqual(retained);
    expect(extended.packagingRevisions).toEqual([packaging]);
  });

  it("writes only a new item's normalized revision and explicit active pointer", async () => {
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [], activeItemRevisionIds: {},
    }));
    const item = pieceItem("new-item", "new-item-v1");
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { itemRevisions: [item], activeItemRevisionIds: { "new-item": item.revisionId } },
    });
    expect(delta.format).toBe("inventoryonce-catalog-delta-v1");
    expect(delta.baseCatalogRoot).toBe(INVENTORY_EMPTY_CATALOG_ROOT);
    expect(delta.catalogRoot).not.toBe(delta.baseCatalogRoot);
    expect(recordNames(delta.records)).toEqual(["active-item:new-item", "item-revision:new-item-v1"]);
    expect(delta.records).toContainEqual(committedRecord({
      kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId, definition: item,
    }));
    expect(delta.records).toContainEqual(committedRecord({
      kind: InventoryCatalogRecordKind.ActiveItem, id: item.itemId, revisionId: item.revisionId,
    }));
    expect(fixture.records.size).toBe(0);
  });

  it("requires an explicit active pointer for a new stable entity", async () => {
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [], activeItemRevisionIds: {},
    }));
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { itemRevisions: [pieceItem("new-item", "new-item-v1")] },
    })).rejects.toThrow("no active definition revision");
  });

  it("leaves the root and touched writes unchanged for an identical repeated declaration", async () => {
    const item = pieceItem("item", "item-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { item: item.revisionId },
    }));
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: {
        itemRevisions: [pieceItem("item", "item-v1")],
        activeItemRevisionIds: { item: item.revisionId },
      },
    });
    expect(delta.records).toEqual([]);
    expect(delta.catalogRoot).toBe(fixture.catalogRoot);
    expect(delta.baseCatalogRoot).toBe(fixture.catalogRoot);
  });

  it("appends a historical revision without replacing the retained active pointer", async () => {
    const current = pieceItem("item", "item-v2");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [current], activeItemRevisionIds: { item: current.revisionId },
    }));
    const historical = pieceItem("item", "item-v1");
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { itemRevisions: [historical] },
    });
    expect(recordNames(delta.records)).toEqual(["item-revision:item-v1"]);
    expect(delta.records).toContainEqual(committedRecord({
      kind: InventoryCatalogRecordKind.ItemRevision, id: historical.revisionId, definition: historical,
    }));
    expect(fixture.records.get(inventoryCatalogKeyIdentity({
      kind: InventoryCatalogRecordKind.ActiveItem, id: "item",
    }))).toMatchObject({ revisionId: "item-v2" });
  });

  it("activates a retained revision of the same stable entity", async () => {
    const old = pieceItem("item", "item-v1");
    const current = pieceItem("item", "item-v2");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [old, current], activeItemRevisionIds: { item: current.revisionId },
    }));
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { activeItemRevisionIds: { item: old.revisionId } },
    });
    expect(delta.records).toEqual([committedRecord({
      kind: InventoryCatalogRecordKind.ActiveItem, id: "item", revisionId: "item-v1",
    })]);
    expect(fixture.readKeys).toContainEqual({
      kind: InventoryCatalogRecordKind.ItemRevision, id: old.revisionId,
    });
  });

  it("rejects activation of another entity's retained revision", async () => {
    const a = pieceItem("a", "a-v1");
    const b = pieceItem("b", "b-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [a, b], activeItemRevisionIds: { a: a.revisionId, b: b.revisionId },
    }));
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { activeItemRevisionIds: { a: b.revisionId } },
    })).rejects.toThrow("belongs to a different item");
  });

  it("preserves revision immutability across stable identities within one family", async () => {
    const retained = pieceItem("a", "shared-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [retained], activeItemRevisionIds: { a: retained.revisionId },
    }));
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: {
        itemRevisions: [pieceItem("b", "shared-v1")],
        activeItemRevisionIds: { b: "shared-v1" },
      },
    })).rejects.toThrow(/immutable|changed|redefin/i);
  });

  it("allows the same revision string in different typed families", async () => {
    const item = pieceItem("item", "shared-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { item: item.revisionId },
    }));
    const packaging = defineScalarInventoryPackaging({
      revisionId: "shared-v1", item, packageUnit: "box", contains: "2",
    });
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { packagingRevisions: [packaging] },
    });
    expect(recordNames(delta.records)).toEqual(["packaging-revision:shared-v1"]);
    expect(inventoryCatalogKeyIdentity({
      kind: InventoryCatalogRecordKind.ItemRevision, id: "shared-v1",
    })).not.toBe(inventoryCatalogKeyIdentity({
      kind: InventoryCatalogRecordKind.PackagingRevision, id: "shared-v1",
    }));
  });

  it("reads only the exact item and inner-package closure for a new outer package", async () => {
    const item = pieceItem("item", "item-v1");
    const unrelated = pieceItem("unrelated", "unrelated-v1");
    const inner = defineScalarInventoryPackaging({
      revisionId: "inner-v1", item, packageUnit: "box", contains: "2",
    });
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [item, unrelated],
      activeItemRevisionIds: { item: item.revisionId, unrelated: unrelated.revisionId },
      packagingRevisions: [inner],
    }));
    const outer = defineScalarInventoryPackaging({
      revisionId: "outer-v1", item, packageUnit: "case", contains: "6",
      innerPackage: { packagingRevisionId: inner.revisionId, count: 3 },
    });
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { packagingRevisions: [outer] },
    });
    expect(recordNames(delta.records)).toEqual(["packaging-revision:outer-v1"]);
    expect(delta.records).toContainEqual(committedRecord({
      kind: InventoryCatalogRecordKind.PackagingRevision, id: outer.revisionId, definition: outer,
    }));
    expect(fixture.readKeys).toContainEqual({
      kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId,
    });
    expect(fixture.readKeys).toContainEqual({
      kind: InventoryCatalogRecordKind.PackagingRevision, id: inner.revisionId,
    });
    expect(fixture.readKeys.some((key) => key.id === unrelated.itemId || key.id === unrelated.revisionId)).toBe(false);
  });

  it("rejects an unresolved exact inner package instead of accepting a partial definition", async () => {
    const item = pieceItem("item", "item-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { item: item.revisionId },
    }));
    const outer = defineScalarInventoryPackaging({
      revisionId: "outer-v1", item, packageUnit: "case", contains: "6",
      innerPackage: { packagingRevisionId: "missing-inner", count: 3 },
    });
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: { packagingRevisions: [outer] },
    })).rejects.toThrow(/unknown.*packag|packag.*missing|packag.*not found/i);
  });

  it("retains source-package ownership even when that composition revision is inactive", async () => {
    const { catalog, packageA, packageB, inactive, fixture } = compositionFixture();
    expect(catalog.activeComposition("kit-open").revisionId).not.toBe(inactive.revisionId);
    const competing = packageComposition({
      compositionId: "other-open", revisionId: "other-open-v1",
      source: packageA, output: packageB, itemRevisions: catalog.itemRevisions,
    });
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: {
        compositionRevisions: [competing],
        activeCompositionRevisionIds: { "other-open": competing.revisionId },
      },
    })).rejects.toThrow("more than one heterogeneous composition");
    expect(fixture.readKeys).toContainEqual({
      kind: InventoryCatalogRecordKind.SourceComposition, id: packageA.revisionId,
    });
  });

  it("rejects a new composition that closes a cycle through a retained package output", async () => {
    const { catalog, packageA, packageB, inactive } = compositionFixture();
    /** Activation loads this retained head before the new edge reaches its two-edge suffix. */
    const headPackage = defineScalarInventoryPackaging({
      revisionId: "cycle-head-package", item: catalog.itemRevision("kit-c-v1"), packageUnit: "head-pack", contains: "1",
    });
    const head = packageComposition({
      compositionId: "kit-open", revisionId: "kit-open-v3",
      source: headPackage, output: packageA, itemRevisions: catalog.itemRevisions,
    });
    const fixture = keyedCatalogFixture(extendInventoryCatalog({
      catalog, packagingRevisions: [headPackage], compositionRevisions: [head],
    }));
    const backEdge = packageComposition({
      compositionId: "back-edge", revisionId: "back-edge-v1",
      source: packageB, output: headPackage, itemRevisions: catalog.itemRevisions,
    });
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      extension: {
        compositionRevisions: [backEdge],
        /** This retained revision is also loaded by activation before its graph path is promoted. */
        activeCompositionRevisionIds: { "back-edge": backEdge.revisionId, "kit-open": head.revisionId },
      },
    })).rejects.toThrow("composition graph contains a cycle");
    expect(fixture.readKeys).toContainEqual({
      kind: InventoryCatalogRecordKind.CompositionRevision, id: inactive.revisionId,
    });
    expect(fixture.readKeys.filter((key) => key.kind === InventoryCatalogRecordKind.CompositionRevision &&
      key.id === head.revisionId)).toHaveLength(1);
  });

  it("normalizes a valid declaration across all six families to the same canonical definitions", async () => {
    const a = pieceItem("a", "a-v1");
    const b = pieceItem("b", "b-v1");
    const itemRevisions = [a, b];
    const packageA = defineScalarInventoryPackaging({
      revisionId: "package-a", item: a, packageUnit: "pack", contains: "1",
    });
    const packageB = defineScalarInventoryPackaging({
      revisionId: "package-b", item: b, packageUnit: "pack", contains: "1",
    });
    const composition = packageComposition({
      compositionId: "open-a", revisionId: "open-a-v1",
      source: packageA, output: packageB, itemRevisions,
    });
    const transformation = defineInventoryTransformation({
      definition: {
        transformationId: "convert-a", revisionId: "convert-a-v1",
        inputs: [{
          lineId: "a-in", itemRevisionId: a.revisionId,
          amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        }],
        outputs: [{
          lineId: "b-out", itemRevisionId: b.revisionId,
          amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        }],
      },
      itemRevisions,
    });
    const collection: InventoryCollectionDefinitionRevision = {
      collectionId: "both", revisionId: "both-v1",
      members: [
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: a.revisionId },
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: b.revisionId },
      ],
    };
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "equivalent", revisionId: "equivalent-v1",
      basisAxisId: "piece-equivalent", basisUnit: "piece-equivalent",
      members: [{ item: a }, { item: b }],
    });
    const extension = {
      itemRevisions,
      activeItemRevisionIds: { a: a.revisionId, b: b.revisionId },
      packagingRevisions: [packageA, packageB],
      compositionRevisions: [composition],
      activeCompositionRevisionIds: { "open-a": composition.revisionId },
      transformationRevisions: [transformation],
      activeTransformationRevisionIds: { "convert-a": transformation.revisionId },
      collectionRevisions: [collection],
      activeCollectionRevisionIds: { both: collection.revisionId },
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { equivalent: pool.revisionId },
    };
    const reordered = { ...extension,
      itemRevisions: [...extension.itemRevisions].reverse(),
      packagingRevisions: [...extension.packagingRevisions].reverse(),
      collectionRevisions: [{ ...collection, members: [...collection.members].reverse() }],
      fungibilityRevisions: [{ ...pool, members: [...pool.members].reverse() }],
    };
    expect(defineInventoryCatalog(reordered)).toEqual(defineInventoryCatalog(extension));
    expect(inventoryCatalogExtensionDigest(reordered)).toBe(inventoryCatalogExtensionDigest(extension));
    const expected = keyedCatalogFixture(defineInventoryCatalog(extension));
    const empty = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [], activeItemRevisionIds: {},
    }));
    const delta = await prepareInventoryCatalogDelta({
      reader: empty.reader, catalogRoot: empty.catalogRoot, extension,
    });
    expect(delta.records).toHaveLength(15);
    expect(delta.records.find((record) =>
      record.kind === InventoryCatalogRecordKind.TransformationRevision && record.id === transformation.revisionId
    )).toMatchObject({ itemIds: ["a", "b"] });
    expect(recordNames(delta.records)).toEqual(recordNames([...expected.records.values()]));
    for (const record of delta.records) {
      expect(record).toEqual(expected.records.get(inventoryCatalogKeyIdentity(record)));
    }
    expect(delta.catalogRoot).toBe(expected.catalogRoot);
    const reorderedDelta = await prepareInventoryCatalogDelta({
      reader: empty.reader, catalogRoot: empty.catalogRoot, extension: reordered,
    });
    expect(reorderedDelta.records).toHaveLength(delta.records.length);
    for (const record of reorderedDelta.records) {
      expect(record).toEqual(expected.records.get(inventoryCatalogKeyIdentity(record)));
    }
    expect(reorderedDelta.catalogRoot).toBe(delta.catalogRoot);
  });

  it("binds record and root commitments to content while ignoring input record order", () => {
    const first = committedRecord({
      kind: InventoryCatalogRecordKind.ActiveItem, id: "item", revisionId: "item-v1",
    });
    const second = committedRecord({
      kind: InventoryCatalogRecordKind.ItemRevision, id: "item-v1", definition: pieceItem("item", "item-v1"),
    });
    const changed = committedRecord({
      kind: InventoryCatalogRecordKind.ActiveItem, id: "item", revisionId: "item-v2",
    });
    expect(first.digest).not.toBe(changed.digest);
    const transformationContent: InventoryCatalogTransformationRecordContent = {
      kind: InventoryCatalogRecordKind.TransformationRevision,
      id: "digest-transform-v1",
      definition: lookupTransformation({
        transformationId: "digest-transform", revisionId: "digest-transform-v1",
        from: pieceItem("a", "a-v1"), to: pieceItem("b", "b-v1"), outputQuantity: "1",
      }),
      itemIds: ["a", "b"],
    };
    expect(inventoryCatalogRecordDigest(transformationContent)).not.toBe(
      inventoryCatalogRecordDigest({ ...transformationContent, itemIds: ["a", "c"] }),
    );
    /** Hold exact identities and relationship membership fixed while changing only the recipe output quantity. */
    const changedRecipe: InventoryCatalogTransformationRecordContent = {
      ...transformationContent,
      definition: lookupTransformation({
        transformationId: "digest-transform", revisionId: "digest-transform-v1",
        from: pieceItem("a", "a-v1"), to: pieceItem("b", "b-v1"), outputQuantity: "2",
      }),
    };
    expect(inventoryCatalogRecordDigest(changedRecipe)).not.toBe(inventoryCatalogRecordDigest(transformationContent));
    expect(advanceInventoryCatalogRoot({
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [committedRecord(changedRecipe)],
    })).not.toBe(advanceInventoryCatalogRoot({
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [committedRecord(transformationContent)],
    }));
    const root = advanceInventoryCatalogRoot({
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [first, second],
    });
    expect(root).toBe(advanceInventoryCatalogRoot({
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [second, first],
    }));
    expect(root).not.toBe(advanceInventoryCatalogRoot({
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [changed, second],
    }));
    expect(advanceInventoryCatalogRoot({ catalogRoot: root, records: [] })).toBe(root);
    const newRevision = committedRecord({
      kind: InventoryCatalogRecordKind.ItemRevision, id: "item-v2", definition: pieceItem("item", "item-v2"),
    });
    expect(advanceInventoryCatalogRoot({ catalogRoot: root, records: [changed, newRevision] })).not.toBe(
      advanceInventoryCatalogRoot({ catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: [changed, newRevision] }),
    );
  });

  it("propagates the captured-root conflict before producing a delta", async () => {
    const item = pieceItem("item", "item-v1");
    const fixture = keyedCatalogFixture(defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { item: item.revisionId },
    }));
    const next = pieceItem("next", "next-v1");
    await expect(prepareInventoryCatalogDelta({
      reader: fixture.reader,
      catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT,
      extension: { itemRevisions: [next], activeItemRevisionIds: { next: next.revisionId } },
    })).rejects.toBeInstanceOf(InventoryCatalogRevisionConflictError);
    expect(fixture.records.size).toBe(2);
  });
});


describe("prepared keyed catalogue lookup", () => {
  it("resolves exact and active definitions with shared collection and composition derivation", async () => {
    const original = compositionFixture();
    const a = original.catalog.itemRevision("kit-a-v1");
    const b = original.catalog.itemRevision("kit-b-v1");
    const child: InventoryCollectionDefinitionRevision = {
      collectionId: "child", revisionId: "child-v1",
      members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: a.revisionId }],
    };
    const parent: InventoryCollectionDefinitionRevision = {
      collectionId: "parent", revisionId: "parent-v1",
      members: [
        { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: child.revisionId },
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: b.revisionId },
      ],
    };
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "kit-equivalent", revisionId: "kit-equivalent-v1",
      basisAxisId: "kit-equivalent", basisUnit: "kit-equivalent",
      members: [{ item: a }, { item: b }],
    });
    const catalog = extendInventoryCatalog({
      catalog: original.catalog,
      collectionRevisions: [child, parent],
      activeCollectionRevisionIds: { child: child.revisionId, parent: parent.revisionId },
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { "kit-equivalent": pool.revisionId },
    });
    const fixture = lookupCatalogFixture(catalog);
    const keys: InventoryCatalogKey[] = [
      { kind: InventoryCatalogRecordKind.ActiveItem, id: a.itemId },
      { kind: InventoryCatalogRecordKind.ActiveComposition, id: "kit-open" },
      { kind: InventoryCatalogRecordKind.SourceComposition, id: original.packageA.revisionId },
      { kind: InventoryCatalogRecordKind.ActiveCollection, id: parent.collectionId },
      { kind: InventoryCatalogRecordKind.ActiveFungibility, id: pool.poolId },
    ];
    const originalKeys = keys.map((key) => ({ ...key }));
    const lookup = await prepareInventoryCatalogLookup({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, keys,
    });
    expect(lookup.activeItem(a.itemId)).toEqual(catalog.activeItem(a.itemId));
    expect(lookup.itemRevision(a.revisionId)).toEqual(catalog.itemRevision(a.revisionId));
    expect(lookup.packagingRevision(original.packageA.revisionId)).toEqual(catalog.packagingRevision(original.packageA.revisionId));
    expect(lookup.activeComposition("kit-open")).toEqual(catalog.activeComposition("kit-open"));
    expect(lookup.compositionRevision(original.inactive.revisionId)).toEqual(catalog.compositionRevision(original.inactive.revisionId));
    expect(lookup.compositionForSourcePackagingRevision(original.packageA.revisionId))
      .toEqual(catalog.compositionForSourcePackagingRevision(original.packageA.revisionId));
    expect(lookup.activeCollection(parent.collectionId)).toEqual(catalog.activeCollection(parent.collectionId));
    expect(lookup.collectionRevision(child.revisionId)).toEqual(catalog.collectionRevision(child.revisionId));
    expect(lookup.collectionItemRevisionIds(parent.revisionId)).toEqual(catalog.collectionItemRevisionIds(parent.revisionId));
    expect(lookup.collectionItemRevisionIds(parent.revisionId)).toEqual(["kit-a-v1", "kit-b-v1"]);
    expect(lookup.measurementAxis(lookup.itemRevision(a.revisionId), "pieces"))
      .toEqual(catalog.measurementAxis(a, "pieces"));
    expect(lookup.activeFungibilityPool(pool.poolId)).toEqual(catalog.activeFungibilityPool(pool.poolId));
    expect(lookup.fungibilityRevision(pool.revisionId)).toEqual(catalog.fungibilityRevision(pool.revisionId));
    expect(fixture.queryCalls).toEqual([]);
    expect(keys).toEqual(originalKeys);
  });

  it("completes only selected item and package buckets across bounded pages", async () => {
    const old = pieceItem("item", "item-v1");
    const current = pieceItem("item", "item-v2");
    const unrelated = pieceItem("unrelated", "unrelated-v1");
    const first = defineScalarInventoryPackaging({
      revisionId: "box-1", item: old, packageUnit: "box", contains: "1",
    });
    const second = defineScalarInventoryPackaging({
      revisionId: "box-2", item: old, packageUnit: "box", contains: "2",
    });
    const unselected = defineScalarInventoryPackaging({
      revisionId: "unrelated-box", item: unrelated, packageUnit: "box", contains: "1",
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [old, current, unrelated],
      activeItemRevisionIds: { item: current.revisionId, unrelated: unrelated.revisionId },
      packagingRevisions: [first, second, unselected],
    });
    const fixture = lookupCatalogFixture(catalog);
    const indexes: Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[] = [
      { index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: "item" },
      { index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: old.revisionId },
    ];
    const originalIndexes = indexes.map((index) => ({ ...index }));
    const lookup = await prepareInventoryCatalogLookup({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, keys: [], indexes,
    });
    expect(lookup.itemRevisionsForItem("item")).toEqual(catalog.itemRevisionsForItem("item"));
    expect(lookup.packagingRevisionsForItemRevision(old.revisionId))
      .toEqual(catalog.packagingRevisions.filter((packaging) => packaging.itemRevisionId === old.revisionId));
    expect(fixture.queryCalls.filter((call) => call.index === InventoryCatalogQueryIndex.ItemRevisionsByItem)
      .map((call) => call.afterRevisionId ?? null)).toEqual([null, old.revisionId]);
    expect(fixture.queryCalls.filter((call) => call.index === InventoryCatalogQueryIndex.PackagingByItemRevision)
      .map((call) => call.afterRevisionId ?? null)).toEqual([null, first.revisionId]);
    expect(fixture.queryCalls.every((call) => call.catalogRoot === fixture.catalogRoot)).toBe(true);
    expect(fixture.queryCalls.every((call) => call.limit === 256)).toBe(true);
    expect(fixture.queryCalls.every((call) =>
      (call.index === InventoryCatalogQueryIndex.ItemRevisionsByItem && call.id === "item") ||
      (call.index === InventoryCatalogQueryIndex.PackagingByItemRevision && call.id === old.revisionId))).toBe(true);
    expect(fixture.readKeys.some((key) => key.id.startsWith("unrelated"))).toBe(false);
    expect(() => lookup.packagingRevisionsForItemRevision(current.revisionId)).toThrow();
    expect(indexes).toEqual(originalIndexes);
  });

  it("keeps From, To and Between active-only while ForItem includes retained transformations", async () => {
    const from = pieceItem("medicine", "medicine-source");
    const to = pieceItem("medicine", "medicine-output");
    const alternateTo = pieceItem("medicine", "medicine-alternate");
    const otherFrom = pieceItem("other", "other-source");
    const otherTo = pieceItem("other", "other-output");
    const historical = lookupTransformation({
      transformationId: "convert", revisionId: "convert-v1", from, to, outputQuantity: "1",
    });
    const active = lookupTransformation({
      transformationId: "convert", revisionId: "convert-v2", from, to, outputQuantity: "2",
    });
    /** This active same-source recipe must remain outside Between's exact output constraint. */
    const differentOutput = lookupTransformation({
      transformationId: "divert", revisionId: "divert-v1", from, to: alternateTo, outputQuantity: "1",
    });
    const reverse = lookupTransformation({
      transformationId: "reverse", revisionId: "reverse-v1", from: to, to: from, outputQuantity: "1",
    });
    const unrelated = lookupTransformation({
      transformationId: "unrelated", revisionId: "unrelated-v1",
      from: otherFrom, to: otherTo, outputQuantity: "1",
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [from, to, alternateTo, otherFrom, otherTo],
      activeItemRevisionIds: { medicine: to.revisionId, other: otherTo.revisionId },
      transformationRevisions: [historical, active, differentOutput, reverse, unrelated],
      activeTransformationRevisionIds: {
        convert: active.revisionId, divert: differentOutput.revisionId, reverse: reverse.revisionId, unrelated: unrelated.revisionId,
      },
    });
    const fixture = lookupCatalogFixture(catalog);
    const lookup = await prepareInventoryCatalogLookup({
      reader: fixture.reader,
      catalogRoot: fixture.catalogRoot,
      keys: [],
      indexes: [
        { index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: from.revisionId },
        { index: InventoryCatalogQueryIndex.TransformationsToRevision, id: to.revisionId },
        { index: InventoryCatalogQueryIndex.TransformationsForItem, id: "medicine" },
      ],
    });
    expect(lookup.transformationsFromRevision(from.revisionId)).toEqual(catalog.transformationsFromRevision(from.revisionId));
    expect(lookup.transformationsToRevision(to.revisionId)).toEqual(catalog.transformationsToRevision(to.revisionId));
    expect(lookup.transformationsBetweenRevisions(from.revisionId, to.revisionId))
      .toEqual(catalog.transformationsBetweenRevisions(from.revisionId, to.revisionId));
    expect(lookup.transformationsFromRevision(from.revisionId).map((definition) => definition.revisionId))
      .toEqual(["convert-v2", "divert-v1"]);
    expect(lookup.transformationsBetweenRevisions(from.revisionId, to.revisionId).map((definition) => definition.revisionId))
      .toEqual(["convert-v2"]);
    expect(lookup.transformationsForItem("medicine")).toEqual(catalog.transformationsForItem("medicine"));
    expect(lookup.transformationsForItem("medicine").map((definition) => definition.revisionId))
      .toEqual(["convert-v1", "convert-v2", "divert-v1", "reverse-v1"]);
    expect(lookup.transformationRevision(historical.revisionId)).toEqual(catalog.transformationRevision(historical.revisionId));
    expect(lookup.activeTransformation("convert")).toEqual(catalog.activeTransformation("convert"));
    expect(() => lookup.transformationsToRevision(from.revisionId)).toThrow();
    expect(fixture.readKeys.some((key) => key.id.startsWith("other") || key.id.startsWith("unrelated"))).toBe(false);
    expect(fixture.queryCalls.every((call) => call.catalogRoot === fixture.catalogRoot)).toBe(true);
  });
});


it("does not expand inactive transformation dependencies for active From and To queries", async () => {
  const from = pieceItem("medicine", "source-old");
  const to = pieceItem("medicine", "output-old");
  const otherFrom = pieceItem("other", "source-current");
  const otherTo = pieceItem("other", "output-current");
  const historical = lookupTransformation({ transformationId: "convert", revisionId: "convert-v1", from, to, outputQuantity: "1" });
  const active = lookupTransformation({ transformationId: "convert", revisionId: "convert-v2", from: otherFrom, to: otherTo, outputQuantity: "1" });
  const catalog = defineInventoryCatalog({ itemRevisions: [from, to, otherFrom, otherTo],
    activeItemRevisionIds: { medicine: to.revisionId, other: otherTo.revisionId },
    transformationRevisions: [historical, active], activeTransformationRevisionIds: { convert: active.revisionId } });
  const fixture = lookupCatalogFixture(catalog);
  const lookup = await prepareInventoryCatalogLookup({ reader: fixture.reader, catalogRoot: fixture.catalogRoot, keys: [], indexes: [
    { index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: from.revisionId },
    { index: InventoryCatalogQueryIndex.TransformationsToRevision, id: to.revisionId },
  ] });
  expect(lookup.transformationsFromRevision(from.revisionId)).toEqual([]);
  expect(lookup.transformationsToRevision(to.revisionId)).toEqual([]);
  expect(fixture.queryCalls.map(
    /** Both selected relationship buckets must be acquired even when their active result is empty. */
    (call) => [call.index, call.id],
  )).toEqual(expect.arrayContaining([
    [InventoryCatalogQueryIndex.TransformationsFromRevision, from.revisionId],
    [InventoryCatalogQueryIndex.TransformationsToRevision, to.revisionId],
  ]));
  expect(fixture.readKeys.length).toBeGreaterThan(0);
  expect(fixture.readKeys.every((key) => key.kind === InventoryCatalogRecordKind.ActiveTransformation)).toBe(true);
});



it("retains only requested collection memberships during keyed reads and admission", async () => {
  /** Each ordinary item contributes one distinct result identity. */
  const items = Array.from({ length: 33 }, (_, index) => pieceItem("membership-item-" + index, "membership-item-v" + index));
  /** Every chain level also reaches the same leaf, so duplicate paths must stay distinct from duplicate items. */
  const collections: InventoryCollectionDefinitionRevision[] = [{
    collectionId: "membership-shared", revisionId: "membership-shared",
    members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: items[32]!.revisionId }],
  }];
  for (let index = 31; index >= 0; index -= 1) {
    const revisionId = "membership-collection-" + index;
    collections.push({
      collectionId: revisionId, revisionId,
      members: [
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: items[index]!.revisionId },
        { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "membership-shared" },
        ...(index === 31 ? [] : [{
          kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "membership-collection-" + (index + 1),
        }]),
      ],
    });
  }
  const catalog = defineInventoryCatalog({
    itemRevisions: items,
    activeItemRevisionIds: Object.fromEntries(items.map((item) => [item.itemId, item.revisionId])),
    collectionRevisions: collections,
    activeCollectionRevisionIds: Object.fromEntries(collections.map((collection) => [collection.collectionId, collection.revisionId])),
  });
  const fixture = lookupCatalogFixture(catalog);
  const lookup = await prepareInventoryCatalogLookup({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    keys: [{ kind: InventoryCatalogRecordKind.CollectionRevision, id: "membership-collection-0" }],
  });
  const expected = items.map((item) => item.revisionId).sort();
  /** Canonical construction continues to retain every complete membership. */
  const leafItem = items[31];
  /** The shared leaf supplies a distinct member outside the chain's last direct item. */
  const sharedItem = items[32];
  if (leafItem === undefined || sharedItem === undefined) throw new Error("Collection membership fixture lost its leaves.");
  /** One supported append names the already-retained graph without requiring any roll-up. */
  const parent: InventoryCollectionDefinitionRevision = {
    /** New stable collection exposed by this publication. */
    collectionId: "membership-parent",
    /** Immutable identity above the retained chain. */
    revisionId: "membership-parent-v1",
    /** Exact retained root whose leaves must remain reachable. */
    members: [{
      /** Preserve a real nested collection dependency. */
      kind: InventoryCollectionMemberKind.CollectionRevision,
      /** The root reaches every distinct item and the shared leaf. */
      revisionId: "membership-collection-0",
    }],
  };
  /** The canonical control computes the same complete new parent membership. */
  const canonicalParent = extendInventoryCatalog({
    /** Previously published, validated definitions. */
    catalog,
    /** Only this parent is new. */
    collectionRevisions: [parent],
    /** A new stable collection must have its active pointer. */
    activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
  });
  expect(canonicalParent.collectionItemRevisionIds(parent.revisionId)).toEqual(expected);
  expect(catalog.collectionItemRevisionIds("membership-collection-0")).toEqual(expected);
  /** Roll-up admission must still resolve a deeply nested item when membership is needed. */
  const rolledUp: InventoryCollectionDefinitionRevision = {
    ...parent,
    /** Separate stable identity for the conversion control. */
    collectionId: "membership-rollup",
    /** Separate immutable conversion definition. */
    revisionId: "membership-rollup-v1",
    /** Explicit conversion of the deepest direct item. */
    rollups: [{
      /** Identity of this scalar view. */
      rollupId: "pieces",
      /** The exact scalar item axis remains the basis. */
      basisAxisId: leafItem.primaryAxis.axisId,
      /** Preserve the item's exact unit. */
      basisUnit: leafItem.primaryAxis.unit,
      /** One legal nested member is sufficient to require membership validation. */
      members: [{
        /** The selected item is reached through the complete retained chain. */
        itemRevisionId: leafItem.revisionId,
        /** Convert the item's declared stock axis. */
        measurementAxisId: leafItem.primaryAxis.axisId,
        /** Exact physical reference quantity. */
        memberQuantity: parseQuantity("1", "piece"),
        /** Exact same-unit contribution to the scalar view. */
        rollupQuantity: parseQuantity("1", "piece"),
      }],
    }],
  };
  /** Capture the canonical conversion result before counting keyed work. */
  const canonicalRollup = extendInventoryCatalog({
    /** Same retained definitions as the keyed reader. */
    catalog,
    /** A real nested roll-up exercises shared membership semantics. */
    collectionRevisions: [rolledUp],
    /** Activate the new conversion definition. */
    activeCollectionRevisionIds: { [rolledUp.collectionId]: rolledUp.revisionId },
  });
  const collectionIds = new Set(collections.map((collection) => collection.revisionId));
  collectionIds.add(parent.revisionId);
  let retainedSlots = 0;
  const nativeSet = Map.prototype.set;
  /** Count the actual member-array slots retained for these public collection identities. */
  const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key, value: Value) {
    if (typeof key === "string" && collectionIds.has(key) && Array.isArray(value)) retainedSlots += value.length;
    return nativeSet.call(this, key, value);
  });
  try {
    const root = lookup.collectionItemRevisionIds("membership-collection-0");
    const firstSlots = retainedSlots;
    const replay = lookup.collectionItemRevisionIds("membership-collection-0");
    const replaySlots = retainedSlots;
    const child = lookup.collectionItemRevisionIds("membership-collection-31");
    const totalSlots = retainedSlots;
    expect(root).toEqual(expected);
    expect(replay).toBe(root);
    expect(child).toEqual([items[31]!.revisionId, items[32]!.revisionId].sort());
    expect(firstSlots).toBeGreaterThan(0);
    expect(firstSlots).toBeLessThanOrEqual(root.length);
    expect(replaySlots).toBe(firstSlots);
    expect(totalSlots).toBeLessThanOrEqual(root.length + child.length);
    /** Isolate slots retained by the new keyed admission from the existing lookup controls. */
    const beforeAdmission = retainedSlots;
    /** Native admission receives only the selected graph through the current keyed reader. */
    const delta = await prepareInventoryCatalogDelta({
      /** The same validated retained records used by the public lookup. */
      reader: fixture.reader,
      /** Every dependency is read at this committed catalogue root. */
      catalogRoot: fixture.catalogRoot,
      /** Publish one parent and its required active pointer. */
      extension: {
        /** The retained descendants are dependencies, never publication rows. */
        collectionRevisions: [parent],
        /** Select the new stable collection's immutable revision. */
        activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
      },
    });
    /** A linear storage bound permits a requested result without every intermediate membership. */
    const admissionSlots = retainedSlots - beforeAdmission;
    expect(recordNames(delta.records)).toEqual([
      "active-collection:" + parent.collectionId,
      "collection-revision:" + parent.revisionId,
    ]);
    expect(delta.records.find((record) => record.kind === InventoryCatalogRecordKind.CollectionRevision)).toMatchObject({
      /** Keyed normalization preserves the canonical definition exactly. */
      definition: canonicalParent.collectionRevision(parent.revisionId),
    });
    /** A roll-up still needs exact transitive membership before it can be accepted. */
    const rollupDelta = await prepareInventoryCatalogDelta({
      /** Reuse the same current keyed protocol without a whole catalogue capability. */
      reader: fixture.reader,
      /** Stable read fence for the control. */
      catalogRoot: fixture.catalogRoot,
      /** Add the valid deeply nested scalar conversion. */
      extension: {
        /** New collection with the explicit nested roll-up. */
        collectionRevisions: [rolledUp],
        /** Required active pointer for its stable identity. */
        activeCollectionRevisionIds: { [rolledUp.collectionId]: rolledUp.revisionId },
      },
    });
    expect(rollupDelta.records.find((record) => record.kind === InventoryCatalogRecordKind.CollectionRevision)).toMatchObject({
      /** The same shared normalization controls quantities and exact membership. */
      definition: canonicalRollup.collectionRevision(rolledUp.revisionId),
    });
    await expect(prepareInventoryCatalogDelta({
      /** Retained definitions remain valid in this rejected application declaration. */
      reader: fixture.reader,
      /** Use the same immutable source cut. */
      catalogRoot: fixture.catalogRoot,
      /** Narrow membership so the declared deep roll-up member is now outside the collection. */
      extension: {
        /** Preserve the conversion while replacing its collection's exact member. */
        collectionRevisions: [{
          ...rolledUp,
          /** The shared leaf does not contain the chain's distinct deepest item. */
          members: [{
            /** A legal direct item reference that cannot satisfy the other item's roll-up. */
            kind: InventoryCollectionMemberKind.ItemRevision,
            /** The separate shared leaf is known and valid. */
            revisionId: sharedItem.revisionId,
          }],
        }],
        /** Supply the ordinary required active pointer. */
        activeCollectionRevisionIds: { [rolledUp.collectionId]: rolledUp.revisionId },
      },
    })).rejects.toThrow("outside collection membership");
    await expect(prepareInventoryCatalogDelta({
      /** Same conformant reader for an invalid nested reference. */
      reader: fixture.reader,
      /** Preserve the committed root. */
      catalogRoot: fixture.catalogRoot,
      /** Unknown nested identities must still fail during normal admission. */
      extension: {
        /** Only the declared nested identity changes. */
        collectionRevisions: [{
          ...parent,
          /** This dependency is absent from the retained and proposed graphs. */
          members: [{
            /** Exercise nested collection reference validation. */
            kind: InventoryCollectionMemberKind.CollectionRevision,
            /** An actually missing exact revision. */
            revisionId: "membership-missing",
          }],
        }],
        /** Valid activation cannot conceal the missing dependency. */
        activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
      },
    })).rejects.toThrow("Unknown nested inventory collection revision");
    await expect(prepareInventoryCatalogDelta({
      /** Same conformant reader for the new cyclic declaration. */
      reader: fixture.reader,
      /** Preserve the committed root. */
      catalogRoot: fixture.catalogRoot,
      /** A self-reference is a real cycle in the proposed graph. */
      extension: {
        /** Keep the proposed identity while making its child cyclic. */
        collectionRevisions: [{
          ...parent,
          /** This parent is also its own nested dependency. */
          members: [{
            /** The cycle is a collection edge, not an unknown item. */
            kind: InventoryCollectionMemberKind.CollectionRevision,
            /** The proposed revision already occurs on the current ancestry. */
            revisionId: parent.revisionId,
          }],
        }],
        /** Supply ordinary activation to reach graph validation. */
        activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
      },
    })).rejects.toThrow("collection graph contains a cycle");
    expect(admissionSlots).toBeLessThanOrEqual(expected.length * 2);

  } finally {
    retain.mockRestore();
  }
});


it("reuses retained roll-up validation when admitting one parent", async () => {
  /** One exact leaf keeps every retained scalar view legal without growing membership. */
  const item = pieceItem("rollup-leaf", "rollup-leaf-v1");
  /** A retained item outside the chain exercises the new parent's membership check. */
  const outside = pieceItem("rollup-outside", "rollup-outside-v1");
  /** Every retained collection declares the same exact one-piece scalar conversion. */
  const rollups: NonNullable<InventoryCollectionDefinitionRevision["rollups"]> = [{
    /** Stable name of the scalar view within each collection revision. */
    rollupId: "pieces",
    /** The declared item axis supplies the scalar basis. */
    basisAxisId: item.primaryAxis.axisId,
    /** Preserve the exact stock unit. */
    basisUnit: item.primaryAxis.unit,
    /** Only this actual leaf contributes to the view. */
    members: [{
      /** Exact retained member reached through the nested chain. */
      itemRevisionId: item.revisionId,
      /** Convert the item's declared stock axis. */
      measurementAxisId: item.primaryAxis.axisId,
      /** One physical piece contributes one scalar piece. */
      memberQuantity: parseQuantity("1", "piece"),
      /** Keep the exact same-unit conversion. */
      rollupQuantity: parseQuantity("1", "piece"),
    }],
  }];
  /** A small immutable chain exposes repeated descendant work without a scale fixture. */
  const collections: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < 32; index += 1) {
    /** Each stable collection has one exact retained revision. */
    const revisionId = "rollup-chain-" + index;
    collections.push({
      collectionId: revisionId, revisionId,
      members: [index === 0
        ? { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }
        : { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "rollup-chain-" + (index - 1) }],
      rollups,
    });
  }
  /** Canonical construction establishes all retained references, cycles and scalar conversions. */
  const catalog = defineInventoryCatalog({
    itemRevisions: [item, outside],
    activeItemRevisionIds: { [item.itemId]: item.revisionId, [outside.itemId]: outside.revisionId },
    collectionRevisions: collections,
    activeCollectionRevisionIds: Object.fromEntries(collections.map((collection) => [collection.collectionId, collection.revisionId])),
  });
  /** The new parent alone is admitted; its retained descendants never become writes. */
  const parent: InventoryCollectionDefinitionRevision = {
    collectionId: "rollup-parent", revisionId: "rollup-parent-v1",
    members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "rollup-chain-31" }],
  };
  /** Compare exact normalized meaning before observing keyed admission work. */
  const canonical = extendInventoryCatalog({
    catalog, collectionRevisions: [parent], activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
  });
  /** The current keyed protocol supplies the same accepted immutable facts. */
  const fixture = keyedCatalogFixture(catalog);
  /** Count only lookups of this fixture's retained collection revisions. */
  const retainedIds = new Set(collections.map((collection) => collection.revisionId));
  /** Every observed lookup still delegates to the ordinary map implementation. */
  const nativeGet = Map.prototype.get;
  let retainedLookups = 0;
  let admissionLookups = 0;
  /** Observe repeated descendant visits rather than only retained flattened-array slots. */
  const observe = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key) {
    if (typeof key === "string" && retainedIds.has(key)) retainedLookups += 1;
    return nativeGet.call(this, key);
  });
  try {
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot,
      extension: { collectionRevisions: [parent], activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId } },
    });
    admissionLookups = retainedLookups;
    expect(recordNames(delta.records)).toEqual([
      "active-collection:" + parent.collectionId, "collection-revision:" + parent.revisionId,
    ]);
    expect(delta.records.find((record) => record.kind === InventoryCatalogRecordKind.CollectionRevision)).toMatchObject({
      definition: canonical.collectionRevision(parent.revisionId),
    });
  } finally {
    observe.mockRestore();
  }
  /** A newly authored roll-up must still prove membership through the retained chain. */
  const rolledUp: InventoryCollectionDefinitionRevision = {
    ...parent, collectionId: "new-rollup-parent", revisionId: "new-rollup-parent-v1", rollups,
  };
  const extension = { collectionRevisions: [rolledUp], activeCollectionRevisionIds: { [rolledUp.collectionId]: rolledUp.revisionId } };
  const converted = await prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension,
  });
  expect(converted.records.find((record) => record.kind === InventoryCatalogRecordKind.CollectionRevision)).toMatchObject({
    definition: extendInventoryCatalog({ catalog, ...extension }).collectionRevision(rolledUp.revisionId),
  });
  await expect(prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: {
      collectionRevisions: [{
        ...rolledUp, members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: outside.revisionId }],
      }],
      activeCollectionRevisionIds: { [rolledUp.collectionId]: rolledUp.revisionId },
    },
  })).rejects.toThrow("outside collection membership");
  expect(admissionLookups).toBeLessThanOrEqual(collections.length * 4);
});

it("normalizes and captures a deep parent-first collection without depending on the JavaScript call stack", async () => {
  const item = pieceItem("deep-item", "deep-item-v1");
  const collections: InventoryCollectionDefinitionRevision[] = [];
  const active: Record<string, string> = {};
  for (let index = 0; index < 5000; index += 1) {
    const revisionId = `deep-${index}`;
    collections.push({ collectionId: revisionId, revisionId, members: [index === 4999
      ? { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }
      : { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: `deep-${index + 1}` }] });
    active[revisionId] = revisionId;
  }
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
    collectionRevisions: collections, activeCollectionRevisionIds: active });
  expect(catalog.collectionItemRevisionIds("deep-0")).toEqual([item.revisionId]);
  expect(catalog.collectionItemRevisionIds("deep-4999")).toEqual([item.revisionId]);
  /** The captured lookup reads only the selected root and its exact descendant closure. */
  const fixture = lookupCatalogFixture(catalog);
  /** Membership is derived synchronously after the selected definitions have been captured. */
  const lookup = await prepareInventoryCatalogLookup({
    /** Keyed reads from the same canonically normalized fixture. */
    reader: fixture.reader,
    /** Published commitment shared by every selected dependency read. */
    catalogRoot: fixture.catalogRoot,
    /** Prepare the parent first so lookup depth cannot rely on declaration order. */
    keys: [{
      /** Capture an exact collection definition. */
      kind: InventoryCatalogRecordKind.CollectionRevision,
      /** The selected parent reaches every deeper collection. */
      id: "deep-0",
    }],
  });
  expect(lookup.collectionItemRevisionIds("deep-0")).toEqual(catalog.collectionItemRevisionIds("deep-0"));
  expect(lookup.collectionItemRevisionIds("deep-4999")).toEqual(catalog.collectionItemRevisionIds("deep-4999"));
});

it.each(["same-key", "new-parent"] as const)("awaits overlapping same-root catalogue dependencies (%s)", async (overlap) => {
  const item = pieceItem("closure-item", "closure-item-v1");
  const unrelated = pieceItem("unrelated", "unrelated-v1");
  const inner = defineScalarInventoryPackaging({
    revisionId: "closure-inner", item, packageUnit: "box", contains: "2",
  });
  const outer = defineScalarInventoryPackaging({
    revisionId: "closure-outer", item, packageUnit: "case", contains: "6",
    innerPackage: { packagingRevisionId: inner.revisionId, count: 3 },
  });
  const parent = defineScalarInventoryPackaging({
    revisionId: "closure-parent", item, packageUnit: "pallet", contains: "12",
    innerPackage: { packagingRevisionId: outer.revisionId, count: 2 },
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item, unrelated],
    activeItemRevisionIds: { [item.itemId]: item.revisionId, [unrelated.itemId]: unrelated.revisionId },
    packagingRevisions: [inner, outer, parent],
  });
  const storage = createInMemoryInventoryDurableStorage();
  await createInventoryOnce({ storage, catalog }).catalog.publish({
    operationId: "publish-closure-fixture", occurredAtEpochMs: 0,
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Dependency extension materialized the world."));
  const query = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => {
    throw new Error("Exact dependency extension queried unrelated buckets.");
  });
  const context = await prepareInventoryScopedCatalog({ storage, keys: [] });
  /** Pause the exact inner-package read after the outer package has already been traversed. */
  let releaseDependency = (): void => {};
  const dependencyGate = new Promise<void>((resolve) => { releaseDependency = resolve; });
  let announceDependency = (): void => {};
  const dependencyEntered = new Promise<void>((resolve) => { announceDependency = resolve; });
  /** The public reader capability permits async exact reads even though the reference method is synchronous. */
  const reader: InventoryCatalogKeyedReader = storage;
  const read = reader.readInventoryCatalogRecords.bind(reader);
  /** Record every requested exact identity, including repeated requests across overlapping calls. */
  const readKeys: InventoryCatalogKey[] = [];
  vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    readKeys.push(...input.keys);
    if (input.keys.some((key) => key.kind === InventoryCatalogRecordKind.PackagingRevision && key.id === inner.revisionId)) {
      announceDependency();
      await dependencyGate;
    }
    return read(input);
  });
  const firstKeys: readonly InventoryCatalogKey[] = [
    { kind: InventoryCatalogRecordKind.PackagingRevision, id: outer.revisionId },
    { kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId },
  ];
  const first = context.catalogForKeys(firstKeys);
  try {
    await Promise.race([
      dependencyEntered,
      first.then(
        /** Successful preparation before the barrier means the intended overlap was not exercised. */
        () => { throw new Error("Catalogue preparation completed before entering the dependency read."); },
      ),
    ]);
    /** The second consumer either reuses the pending root or reaches it through a newly requested parent. */
    const second = context.catalogForKeys([
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: overlap === "same-key" ? outer.revisionId : parent.revisionId },
      { kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId },
    ]).then(
      /** Synchronous semantic reads are legal as soon as this call reports that preparation completed. */
      (prepared) => ({
        inner: prepared.packagingRevision(inner.revisionId),
        item: prepared.itemRevision(item.revisionId),
        selected: prepared.packagingRevision(overlap === "same-key" ? outer.revisionId : parent.revisionId),
      })
    );
    let secondSettled = false;
    void second.then(
      /** Record whether preparation finished before the deliberately held dependency. */
      () => { secondSettled = true; },
      /** A preparation error is also an early settlement and remains visible in allSettled below. */
      () => { secondSettled = true; }
    );
    const results = Promise.allSettled([first, second]);
    // Drain the runnable consumers while the dependency remains behind an explicit reader barrier.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const settledBeforeDependency = secondSettled;
    releaseDependency();
    const [firstResult, secondResult] = await results;
    expect(firstResult?.status).toBe("fulfilled");
    expect(secondResult).toMatchObject({
      status: "fulfilled", value: { inner, item, selected: overlap === "same-key" ? outer : parent },
    });
    expect(settledBeforeDependency).toBe(false);
    expect(await context.catalogForKeys(firstKeys)).toBe(context.catalog);
    expect(new Set(readKeys.map(inventoryCatalogKeyIdentity)).size).toBe(readKeys.length);
    expect(readKeys.some((key) => key.id === unrelated.itemId || key.id === unrelated.revisionId)).toBe(false);
    expect(world).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  } finally { releaseDependency(); }
});


it("continues separate same-root catalogue reads after a transient dependency failure", async () => {
  const item = pieceItem("recoverable-closure-item", "recoverable-closure-item-v1");
  const unrelated = pieceItem("recoverable-unrelated", "recoverable-unrelated-v1");
  const inner = defineScalarInventoryPackaging({
    revisionId: "recoverable-inner", item, packageUnit: "box", contains: "2",
  });
  const outer = defineScalarInventoryPackaging({
    revisionId: "recoverable-outer", item, packageUnit: "case", contains: "6",
    innerPackage: { packagingRevisionId: inner.revisionId, count: 3 },
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item, unrelated],
    activeItemRevisionIds: { [item.itemId]: item.revisionId, [unrelated.itemId]: unrelated.revisionId },
    packagingRevisions: [inner, outer],
  });
  const storage = createInMemoryInventoryDurableStorage();
  await createInventoryOnce({ storage, catalog }).catalog.publish({
    operationId: "publish-recoverable-closure", occurredAtEpochMs: 0,
  });
  const head = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Dependency recovery materialized the world."));
  const query = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => {
    throw new Error("Exact dependency recovery queried unrelated buckets.");
  });
  const context = await prepareInventoryScopedCatalog({
    storage, keys: [{ kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId }],
  });
  /** Hold the one failed inner-package read until the independent request is queued behind it. */
  let releaseDependency = (): void => {};
  const dependencyGate = new Promise<void>((resolve) => { releaseDependency = resolve; });
  let announceDependency = (): void => {};
  const dependencyEntered = new Promise<void>((resolve) => { announceDependency = resolve; });
  /** The failure belongs only to the first exact dependency read at this unchanged root. */
  const transientFailure = new Error("Transient catalogue dependency read failed.");
  /** Later explicit reads reach the real adapter after the one deliberately failed request. */
  let failInnerOnce = true;
  /** The public reader permits an asynchronous failure without changing retained catalogue truth. */
  const reader: InventoryCatalogKeyedReader = storage;
  const read = reader.readInventoryCatalogRecords.bind(reader);
  /** Exact requests distinguish an explicit retry from automatically repeating the failed operation. */
  const readKeys: InventoryCatalogKey[] = [];
  vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    readKeys.push(...input.keys);
    if (failInnerOnce && input.keys.some((key) =>
      key.kind === InventoryCatalogRecordKind.PackagingRevision && key.id === inner.revisionId)) {
      failInnerOnce = false;
      announceDependency();
      await dependencyGate;
      throw transientFailure;
    }
    return read(input);
  });
  const firstKeys: readonly InventoryCatalogKey[] = [
    { kind: InventoryCatalogRecordKind.PackagingRevision, id: outer.revisionId },
    { kind: InventoryCatalogRecordKind.ActiveItem, id: "recoverable-absent-item" },
  ];
  const first = context.catalogForKeys(firstKeys);
  try {
    await Promise.race([
      dependencyEntered,
      first.then(
        /** The failing dependency must be reached before another request is queued. */
        () => { throw new Error("Catalogue preparation completed before its transient dependency failure."); },
      ),
    ]);
    const second = context.catalogForKeys([
      { kind: InventoryCatalogRecordKind.ItemRevision, id: unrelated.revisionId },
    ]);
    const results = Promise.allSettled([first, second]);
    // The pending closure must not expose partial definitions or absence before its dependency settles.
    expect(() => context.catalog.packagingRevision(outer.revisionId)).toThrow("was not prepared");
    expect(() => context.catalog.packagingRevision(inner.revisionId)).toThrow("was not prepared");
    expect(() => context.catalog.activeItem("recoverable-absent-item")).toThrow("was not prepared");
    expect(context.catalog.itemRevision(item.revisionId)).toEqual(item);
    releaseDependency();
    const [firstResult, secondResult] = await results;
    expect(firstResult?.status).toBe("rejected");
    if (firstResult?.status === "rejected") expect(firstResult.reason).toBe(transientFailure);
    expect(secondResult).toEqual({ status: "fulfilled", value: context.catalog });
    expect(context.catalog.itemRevision(unrelated.revisionId)).toEqual(unrelated);
    expect(context.catalog.itemRevision(item.revisionId)).toEqual(item);
    // A failed closure keeps both its partial rows and captured absence private until an explicit retry completes.
    expect(() => context.catalog.packagingRevision(outer.revisionId)).toThrow("was not prepared");
    expect(() => context.catalog.packagingRevision(inner.revisionId)).toThrow("was not prepared");
    expect(() => context.catalog.activeItem("recoverable-absent-item")).toThrow("was not prepared");
    expect(readKeys).toEqual([
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: outer.revisionId },
      { kind: InventoryCatalogRecordKind.ActiveItem, id: "recoverable-absent-item" },
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: inner.revisionId },
      { kind: InventoryCatalogRecordKind.ItemRevision, id: unrelated.revisionId },
    ]);

    /** The later explicit retry must finish the earlier root's dependency that never returned a row. */
    const retried = await context.catalogForKeys(firstKeys);
    expect(retried).toBe(context.catalog);
    expect(retried.packagingRevision(outer.revisionId)).toEqual(outer);
    expect(retried.packagingRevision(inner.revisionId)).toEqual(inner);
    expect(retried.itemRevision(item.revisionId)).toEqual(item);
    expect(() => retried.activeItem("recoverable-absent-item")).toThrow("Unknown active inventory item");
    expect(await context.catalogForKeys(firstKeys)).toBe(context.catalog);
    expect(readKeys).toEqual([
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: outer.revisionId },
      { kind: InventoryCatalogRecordKind.ActiveItem, id: "recoverable-absent-item" },
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: inner.revisionId },
      { kind: InventoryCatalogRecordKind.ItemRevision, id: unrelated.revisionId },
      { kind: InventoryCatalogRecordKind.PackagingRevision, id: inner.revisionId },
    ]);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  } finally { releaseDependency(); }
});


it("admits a new composition head above a long retained chain without recursive validation", async () => {
  const even = pieceItem("composition-chain-even", "composition-chain-even-v1");
  const odd = pieceItem("composition-chain-odd", "composition-chain-odd-v1");
  const itemRevisions = [even, odd];
  /** Stable identities run from leaf to head, so complete construction need not recurse deeply. */
  const chainLength = 10000;
  const packagingRevisions: InventoryPackagingDefinitionRevision[] = [];
  const compositionRevisions: InventoryCompositionDefinitionRevision[] = [];
  const activeCompositionRevisionIds: Record<string, string> = {};
  for (let index = 0; index <= chainLength + 1; index += 1) {
    packagingRevisions.push(defineScalarInventoryPackaging({
      revisionId: "chain-package-" + index, item: index % 2 === 0 ? even : odd, packageUnit: "pack-" + index, contains: "1",
    }));
  }
  for (let index = 1; index <= chainLength; index += 1) {
    const source = packagingRevisions[index];
    const output = packagingRevisions[index - 1];
    if (source === undefined || output === undefined) throw new Error("Missing retained composition chain package.");
    const identity = "chain-composition-" + String(index).padStart(5, "0");
    const composition = packageComposition({
      compositionId: identity, revisionId: identity, source, output, itemRevisions,
    });
    compositionRevisions.push(composition);
    activeCompositionRevisionIds[identity] = identity;
  }
  /** Shared constructors normalize each retained row; descending package indexes make the retained graph acyclic. */
  const fixture = keyedCatalogFixture({
    itemRevisions, activeItemRevisionIds: { [even.itemId]: even.revisionId, [odd.itemId]: odd.revisionId },
    packagingRevisions, compositionRevisions, activeCompositionRevisionIds,
    transformationRevisions: [], activeTransformationRevisionIds: {},
    collectionRevisions: [], activeCollectionRevisionIds: {},
    fungibilityRevisions: [], activeFungibilityRevisionIds: {},
  });
  const source = packagingRevisions[chainLength + 1];
  const output = packagingRevisions[chainLength];
  if (source === undefined || output === undefined) throw new Error("Missing appended composition chain package.");
  const head = packageComposition({
    compositionId: "chain-composition-new", revisionId: "chain-composition-new",
    source, output, itemRevisions,
  });
  /** Resubmitting the retained head cannot hide its edges from the new composition's graph check. */
  const retainedHead = compositionRevisions[chainLength - 1];
  if (retainedHead === undefined) throw new Error("Missing retained composition head.");
  const extension = {
    compositionRevisions: [head, retainedHead], activeCompositionRevisionIds: { [head.compositionId]: head.revisionId },
  };
  /** One new head reaches every retained composition without relying on a leaf-first validation warm-up. */
  const delta = await prepareInventoryCatalogDelta({ reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension });
  expect(recordNames(delta.records)).toEqual([
    "active-composition:" + head.compositionId,
    "composition-revision:" + head.revisionId,
    "source-composition:" + source.revisionId,
  ]);
  expect(delta.records.find((record) => record.kind === InventoryCatalogRecordKind.CompositionRevision))
    .toMatchObject({ definition: head });
  expect(fixture.readKeys).toContainEqual({ kind: InventoryCatalogRecordKind.CompositionRevision, id: "chain-composition-00001" });
}, 20000);

it("reads a historical collection's active pointer without expanding its unrelated active tree", async () => {
  const selected = pieceItem("collection-selected", "collection-selected-v1");
  const unrelated = pieceItem("collection-unrelated", "collection-unrelated-v1");
  const nested: InventoryCollectionDefinitionRevision = {
    collectionId: "collection-child", revisionId: "collection-child-v1",
    members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: unrelated.revisionId }],
  };
  const active: InventoryCollectionDefinitionRevision = {
    collectionId: "collection-root", revisionId: "collection-root-v1",
    members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: nested.revisionId }],
  };
  const historical: InventoryCollectionDefinitionRevision = {
    collectionId: active.collectionId, revisionId: "collection-root-v2",
    members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: selected.revisionId }],
  };
  const catalog = defineInventoryCatalog({
    itemRevisions: [selected, unrelated],
    activeItemRevisionIds: { [selected.itemId]: selected.revisionId, [unrelated.itemId]: unrelated.revisionId },
    collectionRevisions: [active, nested],
    activeCollectionRevisionIds: { [active.collectionId]: active.revisionId, [nested.collectionId]: nested.revisionId },
  });
  const fixture = keyedCatalogFixture(catalog);
  const extension = { collectionRevisions: [historical] };
  const delta = await prepareInventoryCatalogDelta({ reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension });
  expect(recordNames(delta.records)).toEqual(["collection-revision:" + historical.revisionId]);
  expect(delta.records[0]).toMatchObject({ definition: extendInventoryCatalog({ catalog, ...extension }).collectionRevision(historical.revisionId) });
  expect(recordNames(fixture.readKeys)).toEqual([
    "active-collection:" + active.collectionId,
    "collection-revision:" + historical.revisionId,
    "item-revision:" + selected.revisionId,
  ]);

  /** Pointer-only activation needs the accepted exact target without reopening its retained tree. */
  fixture.readKeys.length = 0;
  const unchanged = await prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: { activeCollectionRevisionIds: { [active.collectionId]: active.revisionId } },
  });
  expect(unchanged.records).toEqual([]);
  expect(recordNames(fixture.readKeys)).toEqual([
    "active-collection:" + active.collectionId,
    "collection-revision:" + active.revisionId,
  ]);

  /** A real exact reference promotes the retained collection to a full dependency root. */
  fixture.readKeys.length = 0;
  await prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: {
      collectionRevisions: [{
        collectionId: "collection-parent", revisionId: "collection-parent-v1",
        members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: active.revisionId }],
      }],
      // An activation in the same attempt cannot downgrade the parent's real dependency.
      activeCollectionRevisionIds: {
        [active.collectionId]: active.revisionId, "collection-parent": "collection-parent-v1",
      },
    },
  });
  expect(fixture.readKeys).toContainEqual({ kind: InventoryCatalogRecordKind.CollectionRevision, id: nested.revisionId });
  expect(fixture.readKeys).toContainEqual({ kind: InventoryCatalogRecordKind.ItemRevision, id: unrelated.revisionId });
});

it("admits deep count-one package chains while preserving retained-child arithmetic and cycle checks", async () => {
  const item = pieceItem("package-chain", "package-chain-v1");
  const leaf = defineScalarInventoryPackaging({
    revisionId: "package-chain-leaf", item, packageUnit: "leaf", contains: "1",
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [leaf],
  });
  const fixture = keyedCatalogFixture(catalog);
  /** Outer-first revision order shares one long suffix; every level contains the same exact count-one quantity. */
  const packages: InventoryPackagingDefinitionRevision[] = [];
  let childRevisionId = leaf.revisionId;
  for (let index = 511; index >= 0; index--) {
    const revision = defineScalarInventoryPackaging({
      revisionId: "package-chain-" + String(index).padStart(3, "0"), item,
      packageUnit: "level-" + index, contains: "1", innerPackage: { packagingRevisionId: childRevisionId, count: 1 },
    });
    packages.push(revision);
    childRevisionId = revision.revisionId;
  }
  packages.reverse();
  const delta = await prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension: { packagingRevisions: packages },
  });
  expect(recordNames(delta.records)).toEqual(packages.map((revision) => "packaging-revision:" + revision.revisionId).sort());
  const complete = extendInventoryCatalog({ catalog, packagingRevisions: packages });
  expect(complete.packagingRevisions).toHaveLength(packages.length + 1);
  expect(complete.packagingRevision("package-chain-000").innerPackage?.packagingRevisionId).toBe("package-chain-001");
  expect(complete.packagingRevision("package-chain-511").innerPackage?.packagingRevisionId).toBe(leaf.revisionId);
  expect(complete.packagingRevision(leaf.revisionId)).toEqual(leaf);
  /** Reaching a shared suffix never exempts a new parent from its own exact-content check. */
  const invalidParent = defineScalarInventoryPackaging({
    revisionId: "zz-invalid-package-parent", item, packageUnit: "invalid-parent", contains: "2",
    innerPackage: { packagingRevisionId: "package-chain-000", count: 1 },
  });
  await expect(prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: { packagingRevisions: [...packages, invalidParent] },
  })).rejects.toThrow("fixed contents do not equal");
  /** A retained child still requires each newly declared parent's quantity to match its fixed contents. */
  const invalidRetainedParent = defineScalarInventoryPackaging({
    /** Keep this invalid parent distinct from the valid newly declared chain. */
    revisionId: "zz-invalid-retained-package-parent",
    /** Use the exact item revision shared with the retained leaf. */
    item,
    /** Give the parent its own scalar packaging identity. */
    packageUnit: "invalid-retained-parent",
    /** Deliberately disagree with the one-unit retained leaf contents. */
    contains: "2",
    /** Resolve the direct child from the already admitted catalogue. */
    innerPackage: {
      /** Select the existing leaf rather than any newly declared chain revision. */
      packagingRevisionId: leaf.revisionId,
      /** One retained leaf contains one primary unit, not the declared two. */
      count: 1,
    },
  });
  await expect(prepareInventoryCatalogDelta({
    /** Read the existing admitted leaf through the real keyed fixture. */
    reader: fixture.reader,
    /** Hold the same immutable catalogue cut used by the successful chain. */
    catalogRoot: fixture.catalogRoot,
    /** Admit only this new parent so the arithmetic check must resolve its retained child. */
    extension: {
      /** Keep the retained leaf out of the declaration under test. */
      packagingRevisions: [invalidRetainedParent],
    },
  })).rejects.toThrow("fixed contents do not equal");
  /** Equal contents make this a real graph-cycle rejection rather than an earlier arithmetic mismatch. */
  const firstCycle = defineScalarInventoryPackaging({
    revisionId: "package-cycle-a", item, packageUnit: "cycle-a", contains: "1",
    innerPackage: { packagingRevisionId: "package-cycle-b", count: 1 },
  });
  const secondCycle = defineScalarInventoryPackaging({
    revisionId: "package-cycle-b", item, packageUnit: "cycle-b", contains: "1",
    innerPackage: { packagingRevisionId: firstCycle.revisionId, count: 1 },
  });
  await expect(prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: { packagingRevisions: [...packages, firstCycle, secondCycle] },
  })).rejects.toThrow("graph contains a cycle");
});

it("reads only direct dependencies for one exact composition definition in a retained chain", async () => {
  const even = pieceItem("definition-chain-even", "definition-chain-even-v1");
  const odd = pieceItem("definition-chain-odd", "definition-chain-odd-v1");
  const itemRevisions = [even, odd];
  /** Eight valid package-opening facts distinguish a selected direct dependency from transitive admission work. */
  const packagingRevisions: InventoryPackagingDefinitionRevision[] = [];
  const compositionRevisions: InventoryCompositionDefinitionRevision[] = [];
  const activeCompositionRevisionIds: Record<string, string> = {};
  for (let index = 0; index <= 8; index += 1) {
    packagingRevisions.push(defineScalarInventoryPackaging({
      revisionId: "definition-package-" + index, item: index % 2 === 0 ? even : odd,
      packageUnit: "definition-pack-" + index, contains: "1",
    }));
  }
  for (let index = 1; index <= 8; index += 1) {
    const source = packagingRevisions[index];
    const output = packagingRevisions[index - 1];
    if (source === undefined || output === undefined) throw new Error("Missing direct composition fixture package.");
    const identity = "definition-composition-" + index;
    const composition = packageComposition({ compositionId: identity, revisionId: identity, source, output, itemRevisions });
    compositionRevisions.push(composition);
    activeCompositionRevisionIds[identity] = identity;
  }
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({ operationId: "definition-chain-base", occurredAtEpochMs: 0, extension: {
    itemRevisions, packagingRevisions, compositionRevisions, activeCompositionRevisionIds,
    activeItemRevisionIds: { [even.itemId]: even.revisionId, [odd.itemId]: odd.revisionId },
  } });
  const selected = compositionRevisions[7];
  if (selected === undefined) throw new Error("Missing selected composition definition.");
  const readRecords = storage.readInventoryCatalogRecords.bind(storage);
  /** Observe exact adapter keys without substituting any admitted rows or returned definition. */
  const capturedKeys: InventoryCatalogKey[] = [];
  const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation((input) => {
    for (const key of input.keys) capturedKeys.push(key);
    return readRecords(input);
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact composition definition materialized the world."));
  const query = vi.spyOn(storage, "queryInventoryCatalogRecords");
  try {
    expect(await inventory.compositions.definition(selected.revisionId)).toEqual(selected);
    expect(recordNames(capturedKeys)).toEqual([
      "composition-revision:definition-composition-8",
      "item-revision:definition-chain-even-v1",
      "item-revision:definition-chain-odd-v1",
      "packaging-revision:definition-package-7",
      "packaging-revision:definition-package-8",
      "source-composition:definition-package-8",
    ]);
    /** A new operation may resubmit the same immutable composition without reopening its retained output graph. */
    capturedKeys.length = 0;
    const beforeUnchanged = storage.readSegmentedStockHead();
    const unchanged = await inventory.catalog.extend({
      operationId: "definition-chain-unchanged", occurredAtEpochMs: 1,
      extension: { compositionRevisions: [selected] },
    });
    expect(unchanged.published).toBe(false);
    expect(unchanged.replayed).toBe(false);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(beforeUnchanged.recordSequence);
    expect(await storage.readOperation("definition-chain-unchanged")).toMatchObject({ receipt: unchanged.receipt });
    /** Preserve observed storage work before exercising the immutable-collision control. */
    const unchangedKeys = [...capturedKeys];
    console.info("unchanged composition admission keys", recordNames(unchangedKeys));
    await expect(inventory.catalog.extend({
      operationId: "definition-chain-redefined", occurredAtEpochMs: 2,
      extension: { compositionRevisions: [{ ...selected, metadata: { changed: "yes" } }] },
    })).rejects.toThrow("cannot be redefined");
    expect(query).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
    // One retained definition and its direct dependencies suffice; the seven earlier compositions are unrelated work.
    expect(unchangedKeys.length).toBeLessThanOrEqual(8);
    expect(unchangedKeys).not.toContainEqual({ kind: InventoryCatalogRecordKind.CompositionRevision, id: "definition-composition-1" });
  } finally {
    definitions.mockRestore(); world.mockRestore(); query.mockRestore();
  }
});

it("publishes output-only transformation membership through the reference store", async () => {
  const from = pieceItem("transformation-source", "transformation-source-v1");
  const to = pieceItem("transformation-output", "transformation-output-v1");
  const transformation = lookupTransformation({
    transformationId: "source-to-output", revisionId: "source-to-output-v1", from, to, outputQuantity: "2",
  });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({ operationId: "publish-output-membership", occurredAtEpochMs: 1,
    extension: { itemRevisions: [from, to], transformationRevisions: [transformation],
      activeItemRevisionIds: { [from.itemId]: from.revisionId, [to.itemId]: to.revisionId },
      activeTransformationRevisionIds: { [transformation.transformationId]: transformation.revisionId } } });
  const lookup = await prepareInventoryCatalogLookup({
    reader: storage, catalogRoot: storage.readSegmentedStockHead().catalogRoot, keys: [],
    indexes: [{ index: InventoryCatalogQueryIndex.TransformationsForItem, id: to.itemId }],
  });
  expect(lookup.transformationsForItem(to.itemId)).toEqual([transformation]);
});

it("reuses exact membership across newly declared nested roll-ups", async () => {
  const item = pieceItem("new-rollup-leaf", "new-rollup-leaf-v1");
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
  });
  /** Every newly declared level asks the same one-item membership question. */
  const rollups: NonNullable<InventoryCollectionDefinitionRevision["rollups"]> = [{
    rollupId: "pieces", basisAxisId: item.primaryAxis.axisId, basisUnit: item.primaryAxis.unit,
    members: [{
      itemRevisionId: item.revisionId, measurementAxisId: item.primaryAxis.axisId,
      memberQuantity: parseQuantity("1", "piece"), rollupQuantity: parseQuantity("1", "piece"),
    }],
  }];
  /** A small chain makes repeated descendant work observable without a timing benchmark. */
  const collections: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < 32; index += 1) {
    const revisionId = "new-rollup-chain-" + index;
    collections.push({
      collectionId: revisionId, revisionId, rollups,
      members: [index === 0
        ? { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }
        : { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "new-rollup-chain-" + (index - 1) }],
    });
  }
  /** Parent-first input must retain the same canonical definitions as ordinary catalogue extension. */
  const extension = {
    collectionRevisions: [...collections].reverse(),
    activeCollectionRevisionIds: Object.fromEntries(collections.map((collection) => [collection.collectionId, collection.revisionId])),
  };
  const canonical = extendInventoryCatalog({ catalog, ...extension });
  const fixture = keyedCatalogFixture(catalog);
  const collectionIds = new Set(collections.map((collection) => collection.revisionId));
  /** Count ordinary map accesses returning collection definitions, leaving all production behavior intact. */
  const nativeGet = Map.prototype.get;
  let definitionLookups = 0;
  let admissionLookups = 0;
  const observe = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key) {
    const value = nativeGet.call(this, key);
    if (typeof key === "string" && collectionIds.has(key) && typeof value === "object" && value !== null &&
        "collectionId" in value && "members" in value) definitionLookups += 1;
    return value;
  });
  try {
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension,
    });
    admissionLookups = definitionLookups;
    for (const collection of collections) {
      expect(delta.records.find((record) =>
        record.kind === InventoryCatalogRecordKind.CollectionRevision && record.definition.revisionId === collection.revisionId,
      )).toMatchObject({ definition: canonical.collectionRevision(collection.revisionId) });
    }
    expect(delta.records).toHaveLength(collections.length * 2);
  } finally {
    observe.mockRestore();
  }
  expect(admissionLookups).toBeLessThanOrEqual(collections.length * 8);
});


it.each([16, 32])("reuses retained membership across %i sibling roll-ups", async (size) => {
  /** The shared retained chain contains one exact item. */
  const item = pieceItem("sibling-leaf", "sibling-leaf-v1");
  /** A different valid item lets later controls distinguish exact membership questions. */
  const outside = pieceItem("sibling-outside", "sibling-outside-v1");
  /** Every sibling asks the same scalar membership question. */
  const rollups: NonNullable<InventoryCollectionDefinitionRevision["rollups"]> = [{
    /** Name local to the new collection. */
    rollupId: "pieces",
    /** Use the retained item's declared measurement axis. */
    basisAxisId: item.primaryAxis.axisId,
    /** The scalar view keeps the physical unit. */
    basisUnit: item.primaryAxis.unit,
    /** Only the requested exact item contributes. */
    members: [{
      /** Exact immutable item whose membership must be proved. */
      itemRevisionId: item.revisionId,
      /** The item's stock axis supplies the conversion. */
      measurementAxisId: item.primaryAxis.axisId,
      /** One physical piece contributes to this view. */
      memberQuantity: parseQuantity("1", "piece"),
      /** Preserve the same-unit scalar amount. */
      rollupQuantity: parseQuantity("1", "piece"),
    }],
  }];
  /** Many siblings share this already validated chain; no retained row is rewritten. */
  const retained: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < size; index += 1) {
    const revisionId = "sibling-chain-" + index;
    retained.push({
      /** Stable collection owner. */
      collectionId: revisionId,
      /** Exact retained revision. */
      revisionId,
      /** Each level adds one edge above the same leaf. */
      members: [index === 0
        ? { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }
        : { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "sibling-chain-" + (index - 1) }],
    });
  }
  const catalog = defineInventoryCatalog({
    /** Both identities are valid catalogue members; only one belongs to the chain. */
    itemRevisions: [item, outside],
    /** Current item selection is independent of collection membership. */
    activeItemRevisionIds: { [item.itemId]: item.revisionId, [outside.itemId]: outside.revisionId },
    /** Canonical admission validates the retained references once before measurement. */
    collectionRevisions: retained,
    /** Every retained collection has its current revision selected. */
    activeCollectionRevisionIds: Object.fromEntries(retained.map((collection) => [collection.collectionId, collection.revisionId])),
  });
  /** New independent roots all select the same retained descendant. */
  const siblings: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < size; index += 1) {
    const revisionId = "sibling-parent-" + index;
    siblings.push({
      /** Separate public collection identity. */
      collectionId: revisionId,
      /** Separate exact revision to be admitted. */
      revisionId,
      /** The common retained chain must not be traversed again for each sibling. */
      members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "sibling-chain-" + (size - 1) }],
      /** Each root requests the same supported scalar conversion. */
      rollups,
    });
  }
  const extension = {
    /** One coherent append admits every sibling. */
    collectionRevisions: siblings,
    /** Select each newly admitted revision. */
    activeCollectionRevisionIds: Object.fromEntries(siblings.map((collection) => [collection.collectionId, collection.revisionId])),
  };
  const canonical = extendInventoryCatalog({ catalog, ...extension });
  const fixture = keyedCatalogFixture(catalog);
  const retainedIds = new Set(retained.map((collection) => collection.revisionId));
  /** Observe actual collection-definition lookups without changing any input or map result. */
  const nativeGet = Map.prototype.get;
  let definitionLookups = 0;
  let admissionLookups = 0;
  const observe = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key) {
    const value = nativeGet.call(this, key);
    if (typeof key === "string" && retainedIds.has(key) && typeof value === "object" && value !== null &&
        "collectionId" in value && "members" in value) definitionLookups += 1;
    return value;
  });
  try {
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension,
    });
    admissionLookups = definitionLookups;
    for (const sibling of siblings) {
      expect(delta.records.find((record) =>
        record.kind === InventoryCatalogRecordKind.CollectionRevision && record.definition.revisionId === sibling.revisionId,
      )).toMatchObject({ definition: canonical.collectionRevision(sibling.revisionId) });
    }
    expect(delta.records).toHaveLength(siblings.length * 2);
  } finally {
    observe.mockRestore();
  }
  /** Reading the retained chain and proving its one requested membership has a linear work budget. */
  expect(admissionLookups).toBeLessThanOrEqual(size * 12);

  /** A new item question must not borrow the positive answer for the chain's leaf. */
  const outsideRollups: NonNullable<InventoryCollectionDefinitionRevision["rollups"]> = [{
    /** The outside item has its own exact scalar membership question. */
    rollupId: "pieces",
    /** Use that item's declared measurement axis. */
    basisAxisId: outside.primaryAxis.axisId,
    /** Preserve its physical unit. */
    basisUnit: outside.primaryAxis.unit,
    /** The unrelated exact item is valid, but absent from the retained chain. */
    members: [{
      itemRevisionId: outside.revisionId, measurementAxisId: outside.primaryAxis.axisId,
      memberQuantity: parseQuantity("1", "piece"), rollupQuantity: parseQuantity("1", "piece"),
    }],
  }];
  const disjoint: InventoryCollectionDefinitionRevision = {
    collectionId: "sibling-disjoint", revisionId: "sibling-disjoint-v1",
    members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "sibling-chain-" + (size - 1) }],
    rollups: outsideRollups,
  };
  await expect(prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: {
      collectionRevisions: [...siblings, disjoint],
      activeCollectionRevisionIds: { ...extension.activeCollectionRevisionIds, [disjoint.collectionId]: disjoint.revisionId },
    },
  })).rejects.toThrow("outside collection membership");
  /** A nonmatching shared child must not hide a later direct member with the requested identity. */
  const validDisjoint: InventoryCollectionDefinitionRevision = {
    ...disjoint,
    members: [...disjoint.members, { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: outside.revisionId }],
  };
  const valid = await prepareInventoryCatalogDelta({
    reader: fixture.reader, catalogRoot: fixture.catalogRoot,
    extension: {
      collectionRevisions: [...siblings, validDisjoint],
      activeCollectionRevisionIds: { ...extension.activeCollectionRevisionIds, [validDisjoint.collectionId]: validDisjoint.revisionId },
    },
  });
  expect(valid.records.find((record) =>
    record.kind === InventoryCatalogRecordKind.CollectionRevision && record.definition.revisionId === validDisjoint.revisionId,
  )).toMatchObject({
    definition: extendInventoryCatalog({
      catalog, collectionRevisions: [validDisjoint],
      activeCollectionRevisionIds: { [validDisjoint.collectionId]: validDisjoint.revisionId },
    }).collectionRevision(validDisjoint.revisionId),
  });
});


it("keeps one multi-item roll-up bounded while sharing retained membership answers", async () => {
  const size = 64;
  /** One authored view asks about many exact items in the same retained chain. */
  const items = Array.from({ length: size }, (_, index) => pieceItem("wide-member-" + index, "wide-member-" + index + "-v1"));
  /** This chain must stay a shared graph walk, not one complete walk for every requested item. */
  const collections: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < size; index += 1) {
    const revisionId = "wide-chain-" + index;
    collections.push({
      /** Stable owner of this retained level. */
      collectionId: revisionId,
      /** Exact immutable retained definition. */
      revisionId,
      /** The bottom collection contains all items; upper levels each add one edge. */
      members: index === 0
        ? items.map((item) => ({ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }))
        : [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "wide-chain-" + (index - 1) }],
    });
  }
  const catalog = defineInventoryCatalog({
    /** Every authored conversion names one of these current exact revisions. */
    itemRevisions: items,
    /** Select each item so the fixture is a complete current catalogue. */
    activeItemRevisionIds: Object.fromEntries(items.map((item) => [item.itemId, item.revisionId])),
    /** The chain is already admitted before the measured append. */
    collectionRevisions: collections,
    /** Retained collections also have their current definitions selected. */
    activeCollectionRevisionIds: Object.fromEntries(collections.map((collection) => [collection.collectionId, collection.revisionId])),
  });
  const parent: InventoryCollectionDefinitionRevision = {
    /** One ordinary new collection owns the view. */
    collectionId: "wide-parent",
    /** Exact new definition to admit. */
    revisionId: "wide-parent-v1",
    /** Select the complete retained chain. */
    members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "wide-chain-" + (size - 1) }],
    /** All exact items contribute to one piece-based scalar view. */
    rollups: [{
      rollupId: "pieces", basisAxisId: "pieces", basisUnit: parseQuantity("1", "piece").unit,
      members: items.map((item) => ({
        itemRevisionId: item.revisionId, measurementAxisId: item.primaryAxis.axisId,
        memberQuantity: parseQuantity("1", "piece"), rollupQuantity: parseQuantity("1", "piece"),
      })),
    }],
  };
  const extension = {
    /** Admit only this new parent. */
    collectionRevisions: [parent],
    /** Make its exact definition current. */
    activeCollectionRevisionIds: { [parent.collectionId]: parent.revisionId },
  };
  const canonical = extendInventoryCatalog({ catalog, ...extension });
  const fixture = keyedCatalogFixture(catalog);
  const retainedIds = new Set(collections.map((collection) => collection.revisionId));
  const nativeGet = Map.prototype.get;
  let definitionLookups = 0;
  let admissionLookups = 0;
  const observe = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key) {
    const value = nativeGet.call(this, key);
    if (typeof key === "string" && retainedIds.has(key) && typeof value === "object" && value !== null &&
        "collectionId" in value && "members" in value) definitionLookups += 1;
    return value;
  });
  try {
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension,
    });
    admissionLookups = definitionLookups;
    expect(delta.records.find((record) => record.kind === InventoryCatalogRecordKind.CollectionRevision)).toMatchObject({
      definition: canonical.collectionRevision(parent.revisionId),
    });
    expect(delta.records).toHaveLength(2);
  } finally {
    observe.mockRestore();
  }
  /** A bounded memoization prefix plus one complete graph traversal stays below quadratic pair expansion. */
  expect(admissionLookups).toBeLessThanOrEqual(size * 16);
});


/** Exhausting bounded pair work must retain completed authored-root evidence for later new roll-ups. */
it("reuses authored membership after the bulk traversal exhausts pair work", async () => {
  const size = 64;
  /** The first new view asks every item question across the existing many-item retained chain. */
  const items = Array.from({ length: size }, (_, index) => pieceItem("fallback-item-" + index, "fallback-item-" + index + "-v1"));
  const item = items[0];
  if (item === undefined) throw new Error("The composed membership fixture needs its first exact item.");
  /** Preserve the existing retained shape: 64 leaf members followed by 63 single-child levels. */
  const retained: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < size; index += 1) {
    const revisionId = "fallback-retained-" + index;
    retained.push({
      collectionId: revisionId, revisionId,
      members: index === 0
        ? items.map((member) => ({ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: member.revisionId }))
        : [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "fallback-retained-" + (index - 1) }],
    });
  }
  const catalog = defineInventoryCatalog({
    itemRevisions: items,
    activeItemRevisionIds: Object.fromEntries(items.map((member) => [member.itemId, member.revisionId])),
    collectionRevisions: retained,
    activeCollectionRevisionIds: Object.fromEntries(retained.map((collection) => [collection.collectionId, collection.revisionId])),
  });
  /** This authored root is deliberately first, exhausting the shared finite pair-work budget. */
  const wideParent: InventoryCollectionDefinitionRevision = {
    collectionId: "fallback-a-wide-parent", revisionId: "fallback-a-wide-parent-v1",
    members: [{ kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "fallback-retained-" + (size - 1) }],
    rollups: [{
      rollupId: "pieces", basisAxisId: item.primaryAxis.axisId, basisUnit: item.primaryAxis.unit,
      members: items.map((member) => ({
        itemRevisionId: member.revisionId, measurementAxisId: member.primaryAxis.axisId,
        memberQuantity: parseQuantity("1", "piece"), rollupQuantity: parseQuantity("1", "piece"),
      })),
    }],
  };
  /** The later 32-level authored chain asks one repeated exact item question, as in the existing control. */
  const rollups: NonNullable<InventoryCollectionDefinitionRevision["rollups"]> = [{
    rollupId: "pieces", basisAxisId: item.primaryAxis.axisId, basisUnit: item.primaryAxis.unit,
    members: [{
      itemRevisionId: item.revisionId, measurementAxisId: item.primaryAxis.axisId,
      memberQuantity: parseQuantity("1", "piece"), rollupQuantity: parseQuantity("1", "piece"),
    }],
  }];
  const collections: InventoryCollectionDefinitionRevision[] = [];
  for (let index = 0; index < 32; index += 1) {
    const revisionId = "fallback-z-new-" + index;
    collections.push({
      collectionId: revisionId, revisionId, rollups,
      members: [index === 0
        ? { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: item.revisionId }
        : { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "fallback-z-new-" + (index - 1) }],
    });
  }
  /** One ordinary extension combines the two existing supported shapes without changing their separate bounds. */
  const extension = {
    collectionRevisions: [wideParent, ...collections.slice().reverse()],
    activeCollectionRevisionIds: Object.fromEntries([wideParent, ...collections].map((collection) => [collection.collectionId, collection.revisionId])),
  };
  const canonical = extendInventoryCatalog({ catalog, ...extension });
  const fixture = keyedCatalogFixture(catalog);
  const collectionIds = new Set(collections.map((collection) => collection.revisionId));
  /** Count only new-chain definition reads; wide retained traversal keeps its existing separate control. */
  const nativeGet = Map.prototype.get;
  let definitionLookups = 0;
  let admissionLookups = 0;
  const observe = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key) {
    const value = nativeGet.call(this, key);
    if (typeof key === "string" && collectionIds.has(key) && typeof value === "object" && value !== null &&
        "collectionId" in value && "members" in value) definitionLookups += 1;
    return value;
  });
  try {
    const delta = await prepareInventoryCatalogDelta({
      reader: fixture.reader, catalogRoot: fixture.catalogRoot, extension,
    });
    admissionLookups = definitionLookups;
    for (const collection of [wideParent, ...collections]) {
      expect(delta.records.find((record) =>
        record.kind === InventoryCatalogRecordKind.CollectionRevision && record.definition.revisionId === collection.revisionId,
      )).toMatchObject({ definition: canonical.collectionRevision(collection.revisionId) });
    }
    expect(delta.records).toHaveLength((collections.length + 1) * 2);
  } finally {
    observe.mockRestore();
  }
  console.info("composed catalogue membership work", { admissionLookups, bound: collections.length * 8 });
  expect(admissionLookups).toBeLessThanOrEqual(collections.length * 8);
});
