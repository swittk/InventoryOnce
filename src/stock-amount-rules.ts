import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { InventoryAmountKind, type InventoryAmount } from "./amounts.js";
import {
  InventoryCompositionOutputAmountKind,
  InventoryMeasurementRequirement,
  type InventoryCompositionOutputDefinition,
  type InventoryItemDefinitionRevision,
  type InventoryPackagingDefinitionRevision,
} from "./catalog.js";
import type { InventoryStockPosition, InventoryStockPositionInput } from "./model.js";
import { addInventoryMeasurements, inventoryMeasurementAt, type InventoryMeasurementVector } from "./measurements.js";
import { inventoryMeasurementsConflictingAxis, inventoryMovementBalanceIsStorable } from "./measurement-balance.js";
import { InventoryQuantityRepresentationError } from "./quantity-storage.js";
import { inventoryConservedArrivalCanSettleDeficit } from "./stock-age.js";
import { InventoryEventKind } from "./events.js";
import { compareQuantity, negateQuantity, parseQuantity, quantityEq, type Quantity } from "./quantity.js";

/** Check the exact primary shape shared by a serial trial and committed positive stock. */
export function inventoryActiveSerialQuantityIsValid(primary: Quantity): boolean {
  return quantityEq(primary, parseQuantity("1", primary.unit));
}

/** Exact transfer credit and the physical destination facts already available to its caller. */
interface InventoryTransferCreditInput {
  /** Published destination balance before this credit. */
  readonly balance: InventoryMeasurementVector;
  /** Positive complete measurement vector arriving at the destination. */
  readonly credit: InventoryMeasurementVector;
  /** Whether the configured recording policy permits an arrival to leave existing debt. */
  readonly allowDeficit: boolean;
  /** Serial identity, or undefined for ordinary stock. */
  readonly serialId: string | undefined;
  /** Whether this serial currently owns an embodied placement node. */
  readonly embodied?: boolean;
  /** Already-materialized final vector, when supplied; it must equal balance plus credit exactly. */
  readonly nextBalance?: InventoryMeasurementVector;
}

/** Check the final credit to a transfer destination under the configured deficit policy. */
export function inventoryTransferCreditIsAdmissible({
  balance, credit, allowDeficit, serialId, embodied = false, nextBalance,
}: InventoryTransferCreditInput): boolean {
  const primary = balance.primary.quantity;
  // A credit can leave existing debt only in Record mode. Exact settlement to zero is allowed.
  if (!allowDeficit && primary.amountMinor < 0 && compareQuantity(credit.primary.quantity, negateQuantity(primary)) < 0) {
    return false;
  }
  // Ordinary scalar trials need no vector allocation or materialized final quantity.
  if (nextBalance === undefined && serialId === undefined && balance.independent.length === 0 && credit.independent.length === 0) {
    return inventoryMovementBalanceIsStorable(balance, credit);
  }
  try {
    const next = nextBalance ?? addInventoryMeasurements(balance, credit);
    if (inventoryMeasurementsConflictingAxis(next) !== undefined) return false;
    if (serialId === undefined) return true;
    return next.primary.quantity.amountMinor > 0
      ? inventoryActiveSerialQuantityIsValid(next.primary.quantity)
      : inventoryConservedArrivalCanSettleDeficit({ kind: InventoryEventKind.Transfer }, serialId, embodied);
  } catch (error) {
    if (error instanceof InventoryQuantityRepresentationError) return false;
    throw error;
  }
}

/** Require one primary resource for a positive serialized position. */
export function assertInventoryActiveSerialQuantity(serialIdentity: string, primary: Quantity): void {
  if (!inventoryActiveSerialQuantityIsValid(primary)) {
    throw new Error(`Active serial ${serialIdentity} must represent exactly one primary resource.`);
  }
}

/** Reject unsupported wire discriminators before any amount-specific catalogue lookup or durable planning. */
export function assertInventoryAmountKind(amount: InventoryAmount): void {
  if (
    amount === null || typeof amount !== "object" || Array.isArray(amount) ||
    (amount.kind !== InventoryAmountKind.Measured && amount.kind !== InventoryAmountKind.Package)
  ) {
    throw new Error("Inventory amount kind is invalid.");
  }
}

/** Infer or verify the exact package identity selected by the amount without reading catalogue state. */
export function inventoryPositionWithAmountPackaging(
  position: InventoryStockPositionInput,
  packagingRevisionId: string | undefined,
): InventoryStockPositionInput {
  if (packagingRevisionId === undefined) {
    if (position.packagingRevisionId !== undefined) {
      throw new Error("Movement from intact packaged stock must use packageAmount with that exact revision.");
    }
    return position;
  }
  if (position.packagingRevisionId !== undefined && position.packagingRevisionId !== packagingRevisionId) {
    throw new Error("Stock position packaging revision differs from package amount.");
  }
  return { ...position, packagingRevisionId };
}

/** Resolve the item revision selected by a package, explicit revision, or active catalogue. */
export function findCommandItem(
  catalog: InventoryCatalogLookup,
  position: InventoryStockPositionInput,
  amount: InventoryAmount,
  explicitItemRevisionId: string | undefined,
): InventoryItemDefinitionRevision {
  assertInventoryAmountKind(amount);
  if (amount.kind === InventoryAmountKind.Package) {
    const packaging = catalog.packagingRevision(amount.packagingRevisionId);
    if (packaging.itemId !== position.itemId) {
      throw new Error("Package amount belongs to a different item than the stock position.");
    }
    if (explicitItemRevisionId !== undefined && explicitItemRevisionId !== packaging.itemRevisionId) {
      throw new Error("Explicit item revision differs from exact package revision.");
    }
    return catalog.itemRevision(packaging.itemRevisionId);
  }
  const item = explicitItemRevisionId === undefined
    ? catalog.activeItem(position.itemId) : catalog.itemRevision(explicitItemRevisionId);
  if (item.itemId !== position.itemId) {
    throw new Error("Selected item revision belongs to a different item.");
  }
  return item;
}

/** Reject malformed composition amount discriminators before normalized catalogue rows erase their input shape. */
export function assertInventoryCompositionAmountKind(amount: InventoryCompositionOutputDefinition["amount"]): void {
  if (
    amount === null || typeof amount !== "object" || Array.isArray(amount) ||
    (amount.kind !== InventoryCompositionOutputAmountKind.Measured && amount.kind !== InventoryCompositionOutputAmountKind.Package)
  ) {
    throw new Error("Inventory composition output amount kind is invalid.");
  }
}

/** Return whether automatic primary allocation would lose an unfixed independent measurement. */
export function positionHasUnfixedIndependentMeasuredContents(
  position: InventoryStockPosition,
  item: InventoryItemDefinitionRevision,
  packaging?: InventoryPackagingDefinitionRevision
): boolean {
  return itemHasUnfixedIndependentMeasuredContents(item, packaging,
    /** A nonzero optional axis must be preserved just like a required one. */
    (axis) => inventoryMeasurementAt(position.measurements, axis.axisId, axis.unit).amountMinor !== 0,
  );
}

/** Test the same independent-axis rule against stored or working measurements. */
export function itemHasUnfixedIndependentMeasuredContents(
  item: InventoryItemDefinitionRevision,
  packaging: InventoryPackagingDefinitionRevision | undefined,
  axisIsNonzero: (axis: InventoryItemDefinitionRevision["independentAxes"][number]) => boolean,
): boolean {
  for (const axis of item.independentAxes) {
    if (
      packaging?.fixedContents.independent.some(
        /** Match one package-fixed independent axis by exact axis identity. */
        (measured) => measured.axisId === axis.axisId
      ) === true
    ) {
      continue;
    }
    if (
      axis.requirement === InventoryMeasurementRequirement.Required ||
      axisIsNonzero(axis)
    ) {
      return true;
    }
  }
  return false;
}
