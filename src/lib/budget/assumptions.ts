import { BudgetError } from './errors';
import type { Assumptions, PriceTier } from './types';

/** The values written into Notion's formulas. The importer seeds the database with them. */
export const DEFAULT_ASSUMPTIONS: Readonly<Assumptions> = {
  turnout: 0.75,
  nightlyRepayment: 75,
  franceNights: 1.2,
  otherNights: 2,
};

export const ASSUMPTION_KEYS = Object.keys(DEFAULT_ASSUMPTIONS) as (keyof Assumptions)[];

/** Beds on site, from Notion's `Est Housed` formula. Stored on `days.bed_cap`. */
export const DEFAULT_BED_CAPS = { friday: 92, saturday: 120 } as const;

/** Notion's staff tiers. Sunday is €1,350 plus €330, or €660 from 100 guests. */
export const DEFAULT_PRICE_TIERS: readonly PriceTier[] = [
  { rule: 'Staff tiers (Friday)', minGuests: 0, amountCents: 4650_00 },
  { rule: 'Staff tiers (Friday)', minGuests: 105, amountCents: 5450_00 },
  { rule: 'Staff tiers (Saturday)', minGuests: 0, amountCents: 3400_00 },
  { rule: 'Staff tiers (Saturday)', minGuests: 140, amountCents: 3900_00 },
  { rule: 'Staff tiers (Saturday)', minGuests: 165, amountCents: 4300_00 },
  { rule: 'Staff tiers (Sunday)', minGuests: 0, amountCents: 1680_00 },
  { rule: 'Staff tiers (Sunday)', minGuests: 100, amountCents: 2010_00 },
];

/** Reads `budget_assumptions` rows. Throws rather than guessing when one is missing or impossible. */
export function parseAssumptions(rows: { key: string; value: number }[]): Assumptions {
  const found = new Map(rows.map((row) => [row.key, row.value]));
  const missing = ASSUMPTION_KEYS.filter((key) => !found.has(key));
  if (missing.length > 0) {
    throw new BudgetError(
      `The budget can't be calculated: budget_assumptions has no ${missing.map((key) => `"${key}"`).join(', ')}.`
    );
  }
  const value = (key: keyof Assumptions, max: number) => {
    const number = found.get(key) as number;
    if (!Number.isFinite(number) || number < 0 || number > max) {
      throw new BudgetError(`The budget can't be calculated: "${key}" is ${number}, but must be from 0 to ${max}.`);
    }
    return number;
  };
  return {
    turnout: value('turnout', 1),
    nightlyRepayment: value('nightlyRepayment', 10_000),
    franceNights: value('franceNights', 2),
    otherNights: value('otherNights', 2),
  };
}
