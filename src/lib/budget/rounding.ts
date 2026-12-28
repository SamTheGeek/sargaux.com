/** Notion's `round()`: halves go up, so 2.5 → 3 and -2.5 → -2. Never returns -0. */
export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5) + 0;
}

/**
 * For products of decimal settings, such as 1.1 × 5. Drops binary noise first,
 * so an exact half isn't pushed down to 0.49999999.
 */
export function roundProduct(value: number): number {
  return roundHalfUp(Number(value.toFixed(8)));
}

/** A price in euros or dollars to whole cents. */
export function toCents(amount: number): number;
export function toCents(amount: number | null): number | null;
export function toCents(amount: number | null): number | null {
  return amount === null ? null : roundProduct(amount * 100);
}

export const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};
