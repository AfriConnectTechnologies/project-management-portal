export function toPercent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 100);
}

// The approved project budget is the baseline; budget lines only stand in when no total was set.
export function resolvePlannedBudget(totalBudget: number | null | undefined, allocatedAmount: number): number {
  return totalBudget && totalBudget > 0 ? totalBudget : allocatedAmount;
}
