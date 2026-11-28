import type { InventoryMeasurementVector } from "./measurements.js";

/** Find the first nonzero independent axis that cannot coexist with the primary balance. */
export function inventoryMeasurementsConflictingAxis(value: InventoryMeasurementVector): string | undefined {
  const primarySign = Math.sign(value.primary.quantity.amountMinor);
  for (const measured of value.independent) {
    const sign = Math.sign(measured.quantity.amountMinor);
    if (sign !== 0 && sign !== primarySign) return measured.axisId;
  }
  return undefined;
}
