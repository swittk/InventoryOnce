import { compareInventoryIdentityText } from "./ordering.js";
import { defineInventoryItem, inventoryItemRevisionDigest, inventoryPackagingRevisionDigest } from "./catalog.js";
import type {
  InventoryItemDefinitionRevision,
  InventoryPackagingDefinitionRevision,
} from "./catalog.js";
import { prepareInventoryExtensibleCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { InventoryCatalogQueryIndex, InventoryCatalogRecordKind } from "./keyed-catalog-contract.js";
import { captureInventoryItemCatalog, type InventoryItemCatalogInspectionInput } from "./scoped-catalog-context.js";
import type { ItemId } from "./model.js";
import {
  parseQuantity,
  positiveQuantity,
  quantityToDecimalString,
  unitCode,
} from "./quantity.js";
import type { InventoryDurableStorage } from "./storage.js";
import { commitInventoryCatalogOperation } from "./scoped-catalog.js";
import { inventoryIntentFingerprint } from "./canonical.js";

/** One exact package unit expressed as a quantity of the scalar item's primary unit. */
export interface InventoryScalarPackageLevel {
  /** Exact normalized package unit identity. */
  readonly unit: string;
  /** Positive exact plain-decimal quantity of primary units. */
  readonly primaryQuantity: string;
}

/** Optional partial scalar unit/package declaration carried by one application command. */
export interface InventoryScalarCatalogSeed {
  /** Complete primary unit when the command declares or changes it. */
  readonly primaryUnit?: string;
  /** Complete package list; omission preserves the active revision's list. */
  readonly packageLevels?: readonly InventoryScalarPackageLevel[];
}

/** Fully normalized physical declaration supplied to an application revision-id factory. */
export interface InventoryScalarCatalogDeclaration {
  /** Stable item whose physical unit/package meaning is declared. */
  readonly itemId: ItemId;
  /** Exact normalized primary unit. */
  readonly primaryUnit: string;
  /** Canonically ordered complete package list. */
  readonly packageLevels: readonly InventoryScalarPackageLevel[];
}

/** Immutable definitions created by an application-specific identity factory. */
export interface InventoryScalarCatalogDefinitions {
  /** Exact candidate scalar item revision. */
  readonly item: InventoryItemDefinitionRevision;
  /** Exact package revisions belonging to that item revision. */
  readonly packaging: readonly InventoryPackagingDefinitionRevision[];
}

/** Kind of durable scalar-catalog publication selected by the native lifecycle. */
export enum InventoryScalarCatalogPublicationKind {
  /** Move the active pointer to an already-retained matching revision. */
  ActivateExisting = "activate-existing",
  /** Publish the first retained revision for a stable item. */
  FirstRevision = "first-revision",
  /** Append a new revision and make it active. */
  AppendAndActivate = "append-and-activate",
  /** Append a command-scoped historical revision without changing the active pointer. */
  AppendOnly = "append-only",
}

/** Inputs for selecting, appending, or activating one scalar unit/package revision. */
export interface EnsureInventoryScalarCatalogRevisionInput {
  /** Durable published inventory authority. */
  readonly storage: InventoryDurableStorage;
  /** Stable item identity. */
  readonly itemId: ItemId;
  /** Primary or package unit used by this command. */
  readonly requestedUnit: string;
  /** Optional frozen partial physical declaration from the application command. */
  readonly seed?: InventoryScalarCatalogSeed;
  /** Whether this command may append a previously unseen immutable revision. */
  readonly allowCreate: boolean;
  /** Whether this command may move the active revision pointer. */
  readonly activateRevision?: boolean;
  /** Identity for a required publication; unchanged selections neither create nor replay an operation. */
  readonly operationId: string;
  /** Canonical physical/publication occurrence time. */
  readonly occurredAtEpochMs: number;
  /** Application-specific deterministic revision-id factory used only when append is required. */
  readonly defineRevision?: (
    declaration: InventoryScalarCatalogDeclaration
  ) => InventoryScalarCatalogDefinitions;
  /**
   * Optional audit text selected after the publication kind is known.
   * Constant text belongs to retained intent. A kind callback runs for the selected publication path,
   * including replay, and again only if a rebase changes that kind. Retained events keep their original text.
   */
  readonly reason?:
    | string
    | ((kind: InventoryScalarCatalogPublicationKind) => string);
}

/** Current retained item selection after an optional durable catalogue publication. */
export interface EnsureInventoryScalarCatalogRevisionResult {
  /** Selected lookup for this item, its retained revisions and their exact packages. */
  readonly catalog: InventoryCatalogLookup;
  /** Exact item revision selected from current retained meaning for this call. */
  readonly itemRevisionId: string;
  /** True when this call advanced catalogue truth rather than replaying a publication. */
  readonly published: boolean;
  /** True only when a required publication replayed; an unchanged selection is a read and returns false. */
  readonly replayed: boolean;
}

/** Ensure one scalar declaration against current retained meaning on every call.
 * An unchanged selection is a read. Required publication delegates exact intent and replay
 * checks to the shared catalogue owner; this helper does not freeze selection across calls.
 */
export async function ensureInventoryScalarCatalogRevision({
  storage,
  itemId,
  requestedUnit,
  seed,
  allowCreate,
  activateRevision = false,
  operationId,
  occurredAtEpochMs,
  defineRevision,
  reason,
}: EnsureInventoryScalarCatalogRevisionInput): Promise<EnsureInventoryScalarCatalogRevisionResult> {
  const normalizedItemId = requireCatalogIdentity(itemId, "itemId");
  const normalizedRequestedUnit = normalizeCatalogUnit(requestedUnit);
  const capturedCatalog = await captureInventoryItemCatalog({ storage }, { itemId: normalizedItemId }, false);
  const { catalog } = capturedCatalog;
  const activeItem = catalog.itemRevisionsForItem(normalizedItemId).length === 0
    ? undefined : catalog.activeItem(normalizedItemId);
  const activeRevisionId = activeItem?.revisionId;
  const hasSeed =
    seed?.primaryUnit !== undefined || seed?.packageLevels !== undefined;

  if (!hasSeed && activeItem !== undefined) {
    assertScalarUnitResolves(
      catalog,
      normalizedItemId,
      activeItem.revisionId,
      normalizedRequestedUnit
    );
    return unchangedScalarCatalog(catalog, activeItem.revisionId);
  }
  if (
    !hasSeed &&
    activeItem === undefined &&
    !allowCreate &&
    !activateRevision
  ) {
    throw new Error(
      `Unknown active inventory item '${normalizedItemId}'; this command cannot invent item definition truth.`
    );
  }

  const activePackages =
    activeItem === undefined
      ? []
      : scalarPackageLevelsForRevision(
          catalog,
          normalizedItemId,
          activeItem.revisionId
        );
  const primaryUnit = normalizeCatalogUnit(
    seed?.primaryUnit ?? activeItem?.primaryAxis.unit ?? normalizedRequestedUnit
  );
  if (
    activeItem !== undefined &&
    primaryUnit !== activeItem.primaryAxis.unit &&
    seed?.packageLevels === undefined
  ) {
    throw new Error(
      "Changing an inventory primary unit requires an explicit complete package-level declaration."
    );
  }
  const packageLevels = normalizeScalarPackageLevels(
    seed?.packageLevels,
    primaryUnit,
    activePackages
  );
  assertScalarRequestedUnitDeclared(
    normalizedRequestedUnit,
    primaryUnit,
    packageLevels
  );
  /** An omitted physical field is derived from this active revision, rather than independently asserted. */
  const inheritedActiveRevisionId = activeItem !== undefined &&
    (seed?.primaryUnit === undefined || seed?.packageLevels === undefined)
    ? activeItem.revisionId : undefined;
  const declaration: InventoryScalarCatalogDeclaration = {
    itemId: normalizedItemId,
    primaryUnit,
    packageLevels,
  };
  const matching = matchingScalarPhysicalRevisions(catalog, declaration);
  const selected = selectScalarPhysicalRevision(
    matching,
    activeRevisionId,
    normalizedItemId
  );

  if (selected !== undefined) {
    assertScalarUnitResolves(
      catalog,
      normalizedItemId,
      selected.revisionId,
      normalizedRequestedUnit
    );
    if (!activateRevision || selected.revisionId === activeRevisionId) {
      return unchangedScalarCatalog(catalog, selected.revisionId);
    }
    return publishScalarCatalog({
      storage,
      itemId: normalizedItemId,
      requestedUnit: normalizedRequestedUnit,
      retainedContext: capturedCatalog,
      selectedDefinitions: {
        /** Activation selects the retained item without invoking the application factory. */
        item: selected,
        /** The complete selected package bucket is already captured by item inspection. */
        packaging: catalog.packagingRevisionsForItemRevision(selected.revisionId),
      },
      declaration, allowCreate, activateRevision,
      ...(typeof reason === "string" ? { authoredReason: reason } : {}),
      ...(inheritedActiveRevisionId === undefined ? {} : { expectedActiveItemRevisionId: inheritedActiveRevisionId }),
      operationId,
      occurredAtEpochMs,
      activeItemRevisionIds: { [normalizedItemId]: selected.revisionId },
      reason,
      publicationKind: InventoryScalarCatalogPublicationKind.ActivateExisting,
    });
  }

  if (!allowCreate) {
    throw new Error(
      `Inventory command for '${normalizedItemId}' references an unretained unit/package revision.`
    );
  }
  if (defineRevision === undefined) {
    throw new Error(
      `Inventory scalar declaration for '${normalizedItemId}' needs a deterministic revision factory before it can be appended.`
    );
  }
  const definitions = defineRevision(declaration);
  assertScalarDefinitionsMatchDeclaration(definitions, declaration);
  return publishScalarCatalog({
    storage,
    itemId: normalizedItemId,
    requestedUnit: normalizedRequestedUnit,
    selectedDefinitions: definitions,
    declaration, allowCreate, activateRevision,
    ...(typeof reason === "string" ? { authoredReason: reason } : {}),
    operationId,
    occurredAtEpochMs,
    requireAbsentActiveItem: activeItem === undefined &&
      (!activateRevision || seed?.primaryUnit === undefined || seed?.packageLevels === undefined),
    ...(inheritedActiveRevisionId === undefined ? {} : { expectedActiveItemRevisionId: inheritedActiveRevisionId }),
    itemRevisions: [definitions.item],
    packagingRevisions: definitions.packaging,
    activeItemRevisionIds:
      activeItem === undefined || activateRevision
        ? { [normalizedItemId]: definitions.item.revisionId }
        : {},
    reason,
    publicationKind: activeItem === undefined
      ? InventoryScalarCatalogPublicationKind.FirstRevision
      : activateRevision
      ? InventoryScalarCatalogPublicationKind.AppendAndActivate
      : InventoryScalarCatalogPublicationKind.AppendOnly,
  });
}

/** Resolve an application reason or stable native default for one publication kind. */
function scalarCatalogPublicationReason(
  reason:
    | string
    | ((kind: InventoryScalarCatalogPublicationKind) => string)
    | undefined,
  kind: InventoryScalarCatalogPublicationKind
): string {
  if (typeof reason === "function") return reason(kind);
  if (reason !== undefined) return reason;
  if (kind === InventoryScalarCatalogPublicationKind.ActivateExisting) {
    return "Activate an existing immutable scalar inventory definition revision.";
  }
  if (kind === InventoryScalarCatalogPublicationKind.FirstRevision) {
    return "Publish the first immutable scalar inventory definition revision.";
  }
  if (kind === InventoryScalarCatalogPublicationKind.AppendAndActivate) {
    return "Append and activate an immutable scalar inventory definition revision.";
  }
  return "Append an immutable command-scoped scalar inventory definition revision.";
}

/** Inputs for one durable scalar catalogue append or active-pointer publication. */
interface PublishScalarCatalogInput {
  /** Durable inventory authority storage. */
  readonly storage: InventoryDurableStorage;
  /** Stable item being selected. */
  readonly itemId: ItemId;
  /** Exact command unit that must resolve inside the selected retained revision. */
  readonly requestedUnit: string;
  /** Coherent lookup and publication fence for an already retained item and complete package family. */
  readonly retainedContext?: InventoryItemCatalogInspectionInput;
  /** Complete candidate or retained item/package meaning selected by this publication. */
  readonly selectedDefinitions: InventoryScalarCatalogDefinitions;
  /** Complete normalized physical meaning selected by this scalar command. */
  readonly declaration: InventoryScalarCatalogDeclaration;
  /** Whether the caller permits appending an unretained physical meaning. */
  readonly allowCreate: boolean;
  /** Whether the caller permits changing the active revision. */
  readonly activateRevision: boolean;
  /** Caller-authored constant audit text, independent of a selected kind's callback/default text. */
  readonly authoredReason?: string;
  /** Stable publication retry identity. */
  readonly operationId: string;
  /** Canonical publication occurrence time. */
  readonly occurredAtEpochMs: number;
  /** New immutable item revisions. */
  readonly itemRevisions?: readonly InventoryItemDefinitionRevision[];
  /** New immutable package revisions. */
  readonly packagingRevisions?: readonly InventoryPackagingDefinitionRevision[];
  /** Active item pointers changed by this publication. */
  readonly activeItemRevisionIds?: Readonly<Record<string, string>>;
  /** Recheck missing active state when the first activation intent or a physical declaration field depended on its absence. */
  readonly requireAbsentActiveItem?: boolean;
  /** Active revision used to derive any omitted physical declaration fields. */
  readonly expectedActiveItemRevisionId?: string;
  /** Authored constant or generated kind-dependent text for the accepted catalogue event. */
  readonly reason: EnsureInventoryScalarCatalogRevisionInput["reason"];
  /** Initial selected path, also observed by the audit callback before retained replay. */
  readonly publicationKind: InventoryScalarCatalogPublicationKind;
}

/** Publish one exact extension with its selected result prepared before each fresh commit. */
async function publishScalarCatalog({
  storage,
  itemId,
  requestedUnit,
  retainedContext,
  selectedDefinitions,
  declaration,
  allowCreate,
  activateRevision,
  authoredReason,
  operationId,
  occurredAtEpochMs,
  itemRevisions = [],
  packagingRevisions = [],
  activeItemRevisionIds = {},
  requireAbsentActiveItem = false,
  expectedActiveItemRevisionId,
  reason,
  publicationKind,
}: PublishScalarCatalogInput): Promise<EnsureInventoryScalarCatalogRevisionResult> {
  /** Candidate and retained activation paths select the same exact immutable revision identity. */
  const selectedItemRevisionId = selectedDefinitions.item.revisionId;
  /** Validate both fresh prepared results and a replay's current selection through the same scalar rules. */
  const selectedCatalog = (catalog: InventoryCatalogLookup): InventoryCatalogLookup => {
    assertScalarRevisionBelongsToItem(catalog, itemId, selectedItemRevisionId);
    assertScalarUnitResolves(catalog, itemId, selectedItemRevisionId, requestedUnit);
    return catalog;
  };
  /** Reuse generated audit text across attempts whose selected publication kind stays the same. */
  let selectedPublicationKind = publicationKind;
  /** Retained replay observes the initial selection but keeps the original event's emitted text. */
  let publicationReason = scalarCatalogPublicationReason(reason, selectedPublicationKind);
  /** Stable authored metadata stays independent of an attempt's prepared audit text. */
  const header = { operationId: requireCatalogIdentity(operationId, "operationId"), occurredAtEpochMs, reason: publicationReason };
  /** A retry may need fewer writes while retaining the same complete selected family. */
  const extension = { itemRevisions, packagingRevisions, activeItemRevisionIds };
  /** Use admission normalization so raw factory dimension order cannot change retained item meaning. */
  const selectedItemMeaning = inventoryItemRevisionDigest(defineInventoryItem(selectedDefinitions.item));
  /** Exact non-primary packages define scalar intent; valid primary aliases add no physical meaning. */
  const selectedPackageMeanings: string[] = [];
  /** Immutable package identities prove family equality without rehashing every definition on each attempt. */
  const selectedPackageIds = new Set<string>();
  for (const packaging of selectedDefinitions.packaging) {
    if (packaging.packageUnit !== declaration.primaryUnit) {
      selectedPackageMeanings.push(inventoryPackagingRevisionDigest(packaging));
    }
    selectedPackageIds.add(packaging.revisionId);
  }
  // Factory order may differ from the retained bucket while selecting the same exact package revisions.
  selectedPackageMeanings.sort(compareInventoryIdentityText);
  /** Selection may turn an append into activation; the scalar meaning and selected identities stay the same. */
  const intentFingerprint = inventoryIntentFingerprint([
    "scalar-catalog", header.operationId, occurredAtEpochMs, itemId, requestedUnit, selectedItemRevisionId,
    selectedItemMeaning, selectedPackageMeanings, declaration.primaryUnit,
    declaration.packageLevels.map(
      /** Retain exact canonical package meaning independently of which rows still need publication. */
      (level) => [level.unit, level.primaryQuantity],
    ),
    allowCreate, activateRevision, authoredReason ?? null,
  ]);
  const publication = await commitInventoryCatalogOperation({
    storage, header, allowUnchanged: true, unchangedIsRead: true, intentFingerprint,
    declaration: { kind: "extension", extension },
    /** Keep this attempt's complete selected family and exact packages without acquiring the published world. */
    prepareCatalog: async ({ reader, catalogDelta }) => {
      /** Only a published active pointer may resolve a physical tie; the proposed activation is not authority. */
      const [baseActiveItem] = await reader.readInventoryCatalogRecords({
        catalogRoot: catalogDelta.baseCatalogRoot,
        keys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: itemId }],
      });
      const prepared = await prepareInventoryExtensibleCatalogLookup({
        reader, catalogRoot: catalogDelta.baseCatalogRoot, admittedRecords: catalogDelta.records,
        keys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: itemId }],
        indexes: [{ index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: itemId }],
      });
      const catalog = await prepared.catalogForIndexes(prepared.catalog.itemRevisionsForItem(itemId).map(
        /** Include retained historical and newly admitted packages for every revision in the selected family. */
        (item) => ({ index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: item.revisionId }),
      ));
      /** Recheck complete packages and exact-match ambiguity against this attempt's admitted family. */
      const selected = selectScalarPhysicalRevision(
        matchingScalarPhysicalRevisions(catalog, declaration),
        baseActiveItem?.kind === InventoryCatalogRecordKind.ActiveItem ? baseActiveItem.revisionId : undefined,
        itemId,
      );
      if (selected?.revisionId !== selectedItemRevisionId) {
        throw new Error(
          "Inventory revision '" + selectedItemRevisionId + "' no longer matches the complete scalar declaration for '" + itemId + "'; select the scalar declaration again.",
        );
      }
      /** Fresh publication still fences the complete captured family, including physically equivalent primary aliases. */
      const preparedPackages = catalog.packagingRevisionsForItemRevision(selectedItemRevisionId);
      if (preparedPackages.length !== selectedPackageIds.size || preparedPackages.some(
        /** Admission already enforces immutable meaning for each retained package identity. */
        (packaging) => !selectedPackageIds.has(packaging.revisionId),
      )) {
        throw new Error("Inventory selected package family changed; select the scalar declaration again.");
      }
      if (catalogDelta.records.length > 0) {
        /** Newly admitted item or package definitions make this an append even if a peer retained the item first. */
        const appendsSelectedDefinitions = catalogDelta.records.some(
          /** Item and package rows jointly define the selected physical family. */
          (record) => (record.kind === InventoryCatalogRecordKind.ItemRevision && record.id === selectedItemRevisionId) ||
            (record.kind === InventoryCatalogRecordKind.PackagingRevision && record.definition.itemRevisionId === selectedItemRevisionId),
        );
        /** Describe the writes admitted against this predecessor, rather than the losing initial selection. */
        const acceptedKind = !appendsSelectedDefinitions
          ? InventoryScalarCatalogPublicationKind.ActivateExisting
          : baseActiveItem === undefined
          ? InventoryScalarCatalogPublicationKind.FirstRevision
          : activateRevision
          ? InventoryScalarCatalogPublicationKind.AppendAndActivate
          : InventoryScalarCatalogPublicationKind.AppendOnly;
        if (acceptedKind !== selectedPublicationKind) {
          selectedPublicationKind = acceptedKind;
          publicationReason = scalarCatalogPublicationReason(reason, acceptedKind);
        }
      }
      return { catalog: selectedCatalog(catalog), reason: publicationReason };
    },
    ...(requireAbsentActiveItem ? { requireAbsentActiveItemId: itemId } : {}),
    ...(expectedActiveItemRevisionId === undefined ? {} : {
      expectedActiveItem: { itemId, revisionId: expectedActiveItemRevisionId },
    }),
  });
  // A replay published after the initial capture can repair its active pointer or add a
  // new family. Older completed receipts keep that coherent selection despite unrelated peers.
  const publishedCatalog = publication.replayed
    ? selectedCatalog(
      retainedContext !== undefined && publication.receipt.worldRevision <= retainedContext.fence.worldRevision
        ? retainedContext.catalog
        : (await captureInventoryItemCatalog({ storage }, { itemId }, false)).catalog,
    )
    : publication.catalog;
  return {
    catalog: publishedCatalog,
    itemRevisionId: selectedItemRevisionId,
    published: publication.published && !publication.replayed,
    replayed: publication.replayed,
  };
}

/** Return a current unchanged selection without consulting or creating a durable operation. */
function unchangedScalarCatalog(
  catalog: InventoryCatalogLookup,
  itemRevisionId: string
): EnsureInventoryScalarCatalogRevisionResult {
  return {
    catalog,
    itemRevisionId,
    published: false,
    replayed: false,
  };
}

/** Find physical matches using the complete item-family bucket and package buckets for its candidate revisions. */
function matchingScalarPhysicalRevisions(
  catalog: InventoryCatalogLookup,
  declaration: InventoryScalarCatalogDeclaration
): readonly InventoryItemDefinitionRevision[] {
  const matching: InventoryItemDefinitionRevision[] = [];
  for (const revision of catalog.itemRevisionsForItem(declaration.itemId)) {
    if (
      revision.itemId !== declaration.itemId ||
      revision.primaryAxis.unit !== declaration.primaryUnit ||
      revision.independentAxes.length !== 0
    ) {
      continue;
    }
    const packageLevels = scalarPackageLevelsForRevision(
      catalog,
      declaration.itemId,
      revision.revisionId
    );
    if (scalarPackageLevelsEqual(packageLevels, declaration.packageLevels)) {
      matching.push(revision);
    }
  }
  matching.sort(
    /** Select deterministically when no active physical match exists. */
    (left, right) => compareInventoryIdentityText(left.revisionId, right.revisionId)
  );
  return matching;
}

/** Prefer the active physical match; otherwise require one unambiguous retained meaning. */
function selectScalarPhysicalRevision(
  matching: readonly InventoryItemDefinitionRevision[],
  activeRevisionId: string | undefined,
  itemId: ItemId
): InventoryItemDefinitionRevision | undefined {
  if (activeRevisionId !== undefined) {
    const active = matching.find(
      /** Find the matching revision already selected by the active pointer. */
      (revision) => revision.revisionId === activeRevisionId
    );
    if (active !== undefined) return active;
  }
  if (matching.length <= 1) return matching[0];
  throw new Error(
    `Inventory unit/package declaration for '${itemId}' matches ${matching.length} retained revisions; supply exact revision identity.`
  );
}

/** Normalize one explicit package list or preserve the active list when omitted. */
function normalizeScalarPackageLevels(
  supplied: readonly InventoryScalarPackageLevel[] | undefined,
  primaryUnit: string,
  active: readonly InventoryScalarPackageLevel[]
): readonly InventoryScalarPackageLevel[] {
  if (supplied === undefined) return active;
  const quantityByUnit = new Map<string, string>();
  for (const level of supplied) {
    const unit = normalizeCatalogUnit(level.unit);
    const primaryQuantity = canonicalPositiveDecimal(
      level.primaryQuantity,
      primaryUnit,
      `package '${unit}' primary quantity`
    );
    if (unit === primaryUnit) {
      if (primaryQuantity !== "1") {
        throw new Error(
          `Inventory package '${unit}' aliases primary unit '${primaryUnit}' with quantity ${primaryQuantity}; the primary alias must be 1.`
        );
      }
      continue;
    }
    const existing = quantityByUnit.get(unit);
    if (existing !== undefined && existing !== primaryQuantity) {
      throw new Error(
        `Inventory package unit '${unit}' has conflicting primary quantities ${existing} and ${primaryQuantity}.`
      );
    }
    quantityByUnit.set(unit, primaryQuantity);
  }
  const normalized = [...quantityByUnit].map(
    /** Convert one normalized map entry back to a package declaration. */
    ([unit, primaryQuantity]) => ({ unit, primaryQuantity })
  );
  normalized.sort(compareScalarPackageLevel);
  return normalized;
}

/** Read scalar package declarations using the exact item key and its complete package bucket. */
function scalarPackageLevelsForRevision(
  catalog: InventoryCatalogLookup,
  itemId: ItemId,
  itemRevisionId: string
): readonly InventoryScalarPackageLevel[] {
  const item = assertScalarRevisionBelongsToItem(
    catalog,
    itemId,
    itemRevisionId
  );
  if (item.independentAxes.length !== 0) {
    throw new Error(
      `Inventory item revision '${itemRevisionId}' is not a scalar definition.`
    );
  }
  const levels: InventoryScalarPackageLevel[] = [];
  for (const packaging of catalog.packagingRevisionsForItemRevision(itemRevisionId)) {
    if (
      packaging.itemId !== itemId ||
      packaging.itemRevisionId !== itemRevisionId
    ) {
      continue;
    }
    const level = scalarPackageLevelFromDefinition(packaging, item);
    if (level.unit === item.primaryAxis.unit) {
      if (level.primaryQuantity !== "1") {
        throw new Error(
          `Inventory package '${level.unit}' aliases primary unit '${item.primaryAxis.unit}' with quantity ${level.primaryQuantity}; the primary alias must be 1.`
        );
      }
      continue;
    }
    levels.push(level);
  }
  levels.sort(compareScalarPackageLevel);
  return levels;
}

/** Convert one exact simple scalar package definition to its physical declaration. */
function scalarPackageLevelFromDefinition(
  packaging: InventoryPackagingDefinitionRevision,
  item: InventoryItemDefinitionRevision
): InventoryScalarPackageLevel {
  if (
    packaging.fixedContents.primary.axisId !== item.primaryAxis.axisId ||
    packaging.fixedContents.primary.quantity.unit !== item.primaryAxis.unit ||
    packaging.fixedContents.independent.length !== 0
  ) {
    throw new Error(
      `Inventory package revision '${packaging.revisionId}' is not a simple scalar package.`
    );
  }
  return {
    unit: packaging.packageUnit,
    primaryQuantity: canonicalPositiveDecimal(
      quantityToDecimalString(packaging.fixedContents.primary.quantity),
      item.primaryAxis.unit,
      `package revision '${packaging.revisionId}' primary quantity`
    ),
  };
}

/** Require a command unit to name the primary axis or one immutable package. */
function assertScalarRequestedUnitDeclared(
  requestedUnit: string,
  primaryUnit: string,
  packageLevels: readonly InventoryScalarPackageLevel[]
): void {
  if (
    requestedUnit !== primaryUnit &&
    !packageLevels.some(
      /** Return whether this package declaration exposes the requested unit. */
      (level) => level.unit === requestedUnit
    )
  ) {
    throw new Error(
      `Inventory command unit '${requestedUnit}' is neither primary unit '${primaryUnit}' nor a declared package revision.`
    );
  }
}

/** Resolve a command unit using the exact item key; non-primary units also require its complete package bucket. */
function assertScalarUnitResolves(
  catalog: InventoryCatalogLookup,
  itemId: ItemId,
  itemRevisionId: string,
  requestedUnit: string
): void {
  const item = assertScalarRevisionBelongsToItem(
    catalog,
    itemId,
    itemRevisionId
  );
  if (item.primaryAxis.unit === requestedUnit) return;
  let matchingPackages = 0;
  for (const packaging of catalog.packagingRevisionsForItemRevision(itemRevisionId)) {
    if (
      packaging.itemId === itemId &&
      packaging.itemRevisionId === itemRevisionId &&
      packaging.packageUnit === requestedUnit
    ) {
      matchingPackages += 1;
    }
  }
  if (matchingPackages !== 1) {
    throw new Error(
      `Inventory command unit '${requestedUnit}' resolves to ${matchingPackages} package revisions for exact item revision '${itemRevisionId}'.`
    );
  }
}

/** Require stable-item ownership using only the prepared exact item-revision key. */
function assertScalarRevisionBelongsToItem(
  catalog: InventoryCatalogLookup,
  itemId: ItemId,
  itemRevisionId: string
): InventoryItemDefinitionRevision {
  const item = catalog.itemRevision(itemRevisionId);
  if (item.itemId !== itemId) {
    throw new Error(
      `Inventory revision '${itemRevisionId}' belongs to '${item.itemId}', not '${itemId}'.`
    );
  }
  return item;
}

/** Validate one application-created candidate against the normalized declaration. */
function assertScalarDefinitionsMatchDeclaration(
  definitions: InventoryScalarCatalogDefinitions,
  declaration: InventoryScalarCatalogDeclaration
): void {
  if (
    definitions.item.itemId !== declaration.itemId ||
    definitions.item.primaryAxis.unit !== declaration.primaryUnit ||
    definitions.item.independentAxes.length !== 0
  ) {
    throw new Error(
      "Inventory scalar revision factory returned an item with different physical declaration."
    );
  }
  const levels = definitions.packaging.map(
    /** Convert each candidate package to its exact scalar declaration. */
    (packaging) => {
      if (
        packaging.itemId !== definitions.item.itemId ||
        packaging.itemRevisionId !== definitions.item.revisionId
      ) {
        throw new Error(
          "Inventory scalar revision factory returned a package for another item revision."
        );
      }
      return scalarPackageLevelFromDefinition(packaging, definitions.item);
    }
  );
  levels.sort(compareScalarPackageLevel);
  if (!scalarPackageLevelsEqual(levels, declaration.packageLevels)) {
    throw new Error(
      "Inventory scalar revision factory returned a different package declaration."
    );
  }
}

/** Compare complete normalized scalar package lists exactly. */
function scalarPackageLevelsEqual(
  left: readonly InventoryScalarPackageLevel[],
  right: readonly InventoryScalarPackageLevel[]
): boolean {
  return (
    left.length === right.length &&
    left.every(
      /** Compare one same-index canonical package declaration. */
      (level, index) =>
        level.unit === right[index]?.unit &&
        level.primaryQuantity === right[index]?.primaryQuantity
    )
  );
}

/** Sort package identity independently of application UI order. */
function compareScalarPackageLevel(
  left: InventoryScalarPackageLevel,
  right: InventoryScalarPackageLevel
): number {
  const unitOrder = compareInventoryIdentityText(left.unit, right.unit);
  return unitOrder === 0
    ? compareInventoryIdentityText(left.primaryQuantity, right.primaryQuantity)
    : unitOrder;
}

/** Normalize one non-empty inventory unit without applying application vocabulary aliases. */
function normalizeCatalogUnit(value: string): string {
  return unitCode(value);
}

/** Require one stable non-empty catalogue/application identity. */
function requireCatalogIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error(`Inventory ${label} must not be empty.`);
  }
  return normalized;
}

/** Parse one positive exact quantity and render its minimal plain-decimal identity. */
function canonicalPositiveDecimal(
  value: string,
  unit: string,
  label: string
): string {
  const quantity = positiveQuantity(parseQuantity(value, unit), label);
  const rendered = quantityToDecimalString(quantity);
  if (!rendered.includes(".")) return rendered;
  return rendered.replace(/0+$/, "").replace(/\.$/, "");
}
