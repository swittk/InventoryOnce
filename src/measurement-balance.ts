import { addInventoryMeasurements, negateInventoryMeasurements, type InventoryMeasurementVector } from "./measurements.js";
import { InventoryQuantityRepresentationError, inventoryQuantityChangeFitsStorage } from "./quantity-storage.js";
import { compareQuantity, negateQuantity } from "./quantity.js";

/** Find the first nonzero independent axis that cannot coexist with the primary balance. */
export function inventoryMeasurementsConflictingAxis(value: InventoryMeasurementVector): string | undefined {
  const primarySign = Math.sign(value.primary.quantity.amountMinor);
  for (const measured of value.independent) {
    const sign = Math.sign(measured.quantity.amountMinor);
    if (sign !== 0 && sign !== primarySign) return measured.axisId;
  }
  return undefined;
}

/** Check whether an exact credit or debit preserves a storable coherent signed vector. */
export function inventoryMovementBalanceIsStorable(
  balance: InventoryMeasurementVector,
  movement: InventoryMeasurementVector,
  sign: 1 | -1 = 1,
): boolean {
  if (balance.independent.length === 0 && movement.independent.length === 0) {
    return inventoryQuantityChangeFitsStorage(balance.primary.quantity, movement.primary.quantity, sign);
  }
  try {
    const change = sign === 1 ? movement : negateInventoryMeasurements(movement);
    return inventoryMeasurementsConflictingAxis(addInventoryMeasurements(balance, change)) === undefined;
  } catch (error) {
    if (error instanceof InventoryQuantityRepresentationError) return false;
    throw error;
  }
}

/** Check the final credit to a transfer destination under the configured deficit policy. */
export function inventoryTransferCreditIsAdmissible(
  balance: InventoryMeasurementVector,
  credit: InventoryMeasurementVector,
  allowDeficit: boolean,
): boolean {
  const primary = balance.primary.quantity;
  // A credit can leave existing debt only in Record mode. Exact settlement to zero is allowed.
  if (!allowDeficit && primary.amountMinor < 0 && compareQuantity(credit.primary.quantity, negateQuantity(primary)) < 0) {
    return false;
  }
  return inventoryMovementBalanceIsStorable(balance, credit);
}
