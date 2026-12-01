import { InventoryCatalogRecordKind } from "./keyed-catalog-contract.js";
import { readInventoryScopedPositionSelection } from "./scoped-summaries.js";
import type { InventoryDurableStorage } from "./storage.js";
import type { InventoryCatalog, InventoryTransformationDefinitionRevision } from "./catalog.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import type {
  InventoryOncePlanTransformationDefinitionInput,
  InventoryOnceTransformationInputPlan,
  InventoryOnceTransformationPlan,
} from "./facade.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementsCoverRequired,
  zeroInventoryMeasurements,
} from "./measurements.js";
import type { InventoryStockPosition } from "./model.js";
import { inventoryPositionIsDeficit } from "./deficits.js";
import { normalizeInventoryStockSelector, type InventoryStockSelector } from "./selectors.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Captured exact physical inputs for one immutable transformation preview. */
export interface PlanInventoryTransformationPreviewInput extends InventoryOncePlanTransformationDefinitionInput {
  /** Retained definitions from the accepted shared publication. */
  readonly catalog: InventoryCatalogLookup;
  /** Revision shared by the retained definitions and every selected input row. */
  readonly worldRevision: number;
  /** Read signed rows in canonical position order using the complete normalized selector. */
  readonly positionsForSelector: (
    selector: InventoryStockSelector
  ) => readonly InventoryStockPosition[];
}

/** Independently check each transformation input through the shared indexed/canonical preview; overlapping stock is not allocated. */
export function planInventoryTransformationPreview(
  input: PlanInventoryTransformationPreviewInput
): InventoryOnceTransformationPlan {
  const definition = input.catalog.transformationRevision(input.transformationRevisionId);
  /** Keep one result per authored input line without replacing its exact item/form identity. */
  const plannedInputs: InventoryOnceTransformationInputPlan[] = [];
  /** Every line must be sufficient on its own; repeated physical rows do not prove joint feasibility. */
  let applicable = true;
  for (const line of definition.inputs) {
    const selector = inventoryTransformationPreviewSelector({
      catalog: input.catalog,
      line,
      ...(input.selectorsByInputLine === undefined ? {} : { selectorsByInputLine: input.selectorsByInputLine }),
    });
    /** Deficit rows are debt evidence, never allocatable transformation input. */
    const positions: InventoryStockPosition[] = [];
    /** This line counts its full selected stock independently of every other input line. */
    let available = zeroInventoryMeasurements(line.amount);
    for (const position of input.positionsForSelector(selector)) {
      if (inventoryPositionIsDeficit(position)) continue;
      positions.push(position);
      available = addInventoryMeasurements(available, position.measurements);
    }
    const sufficient = inventoryMeasurementsCoverRequired(available, line.amount);
    if (!sufficient) applicable = false;
    plannedInputs.push({
      lineId: line.lineId,
      itemRevisionId: line.itemRevisionId,
      selector,
      required: line.amount,
      available,
      positions,
      sufficient,
    });
  }
  return {
    definition,
    worldRevision: input.worldRevision,
    inputs: Object.freeze(plannedInputs),
    outputs: definition.outputs,
    applicable,
  };
}

/** One exact transformation input and the caller's optional per-line physical selection. */
export interface InventoryTransformationPreviewSelectorInput {
  /** Definitions captured with the physical rows. */
  readonly catalog: InventoryCatalogLookup;
  /** Exact line retained by the immutable transformation definition. */
  readonly line: InventoryTransformationDefinitionRevision["inputs"][number];
  /** Caller-authored selectors keyed by stable input line identity. */
  readonly selectorsByInputLine?: Readonly<Record<string, InventoryStockSelector>>;
}

/** Share exact form and item checks between native acquisition and physical input calculation. */
export function inventoryTransformationPreviewSelector(
  input: InventoryTransformationPreviewSelectorInput
): InventoryStockSelector {
  const { line } = input;
  const item = input.catalog.itemRevision(line.itemRevisionId);
  const requested = input.selectorsByInputLine === undefined
    ? undefined
    : inventorySparseRecordValue(input.selectorsByInputLine, line.lineId);
  if (requested !== undefined && requested.itemId !== item.itemId) {
    throw new Error(`Transformation input '${line.lineId}' selector belongs to another item.`);
  }
  if (requested?.itemRevisionIds !== undefined && !requested.itemRevisionIds.includes(line.itemRevisionId)) {
    throw new Error(
      `Transformation input '${line.lineId}' selector excludes required form revision '${line.itemRevisionId}'.`
    );
  }
  return normalizeInventoryStockSelector({
    ...(requested ?? { itemId: item.itemId }),
    itemId: item.itemId,
    itemRevisionIds: [line.itemRevisionId],
  });
}

/** Native physical transformation preview using the shared selected-row acquisition. */
export interface ReadInventoryScopedTransformationPlanInput extends InventoryOncePlanTransformationDefinitionInput {
  /** Durable adapter owning the current catalogue, physical rows and topology. */
  readonly storage: InventoryDurableStorage;
  /** Complete definitions only when deliberately configuring canonical genesis. */
  readonly configuredCatalog?: InventoryCatalog;
}

/** Capture one exact transformation and all selected input rows under the same native publication fence. */
export function readInventoryScopedTransformationPlan(
  input: ReadInventoryScopedTransformationPlanInput
): Promise<InventoryOnceTransformationPlan | undefined> {
  return readInventoryScopedPositionSelection({
    storage: input.storage,
    ...(input.configuredCatalog === undefined ? {} : { configuredCatalog: input.configuredCatalog }),
    catalogKeys: [{ kind: InventoryCatalogRecordKind.TransformationRevision, id: input.transformationRevisionId }],
    /** Use the same item/form validation as the final physical input calculation. */
    selectorsForCatalog: (catalog) => {
      const selectors: InventoryStockSelector[] = [];
      for (const line of catalog.transformationRevision(input.transformationRevisionId).inputs) {
        selectors.push(inventoryTransformationPreviewSelector({
          catalog,
          line,
          ...(input.selectorsByInputLine === undefined ? {} : { selectorsByInputLine: input.selectorsByInputLine }),
        }));
      }
      return selectors;
    },
    /** Reuse accepted physical rows and exact publication identity in the shared planner. */
    read: (catalog, positionsForSelector, worldRevision) => planInventoryTransformationPreview({
      catalog,
      worldRevision,
      positionsForSelector,
      transformationRevisionId: input.transformationRevisionId,
      ...(input.selectorsByInputLine === undefined ? {} : { selectorsByInputLine: input.selectorsByInputLine }),
    }),
  });
}
