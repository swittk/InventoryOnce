import { addInventoryMeasurements, type InventoryMeasurementVector } from "./measurements.js";
import { InventoryQuantityRepresentationError, inventoryQuantityChangeFitsStorage } from "./quantity-storage.js";

/** Find the first nonzero independent axis that cannot coexist with the primary balance. */
export function inventoryMeasurementsConflictingAxis(value: InventoryMeasurementVector): string | undefined {
  const primarySign = Math.sign(value.primary.quantity.amountMinor);
  for (const measured of value.independent) {
    const sign = Math.sign(measured.quantity.amountMinor);
    if (sign !== 0 && sign !== primarySign) return measured.axisId;
  }
  return undefined;
}

/** Check whether an exact destination credit preserves a storable coherent signed vector. */
export function inventoryDestinationBalanceIsStorable(
  balance: InventoryMeasurementVector,
  credit: InventoryMeasurementVector
): boolean {
  if (balance.independent.length === 0 && credit.independent.length === 0) {
    return inventoryQuantityChangeFitsStorage(balance.primary.quantity, credit.primary.quantity, 1);
  }
  try {
    return inventoryMeasurementsConflictingAxis(addInventoryMeasurements(balance, credit)) === undefined;
  } catch (error) {
    if (error instanceof InventoryQuantityRepresentationError) return false;
    throw error;
  }
}
