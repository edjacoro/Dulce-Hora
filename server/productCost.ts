export type CostBasis = "legacy_line" | "unit" | "kg";

export function productQuantity(rawQuantity: number, basis: CostBasis) {
  return basis === "kg" ? rawQuantity / 1000 : rawQuantity;
}

export function productEstimatedCost(rawQuantity: number, unitCost: number | null, basis: CostBasis) {
  return unitCost === null || basis === "legacy_line" ? null : productQuantity(rawQuantity, basis) * unitCost;
}
