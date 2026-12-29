/** What each expense line costs, under three views of the guest list. */
import { BudgetError } from './errors';
import { paidHeads, type DayHeadcount, type Heads } from './headcounts';
import { housedPriceCents } from './rooms';
import { roundHalfUp } from './rounding';
import type { CountingRules } from './rules';
import type { Assumptions, ExpenseFacts, PriceTier, PricingRule } from './types';

/**
 * - `projected`: confirmed guests plus everyone who hasn't answered. Notion's `Amount`.
 * - `confirmed`: only guests who said yes.
 * - `estimate`: the expected turnout.
 */
export type View = 'projected' | 'confirmed' | 'estimate';
export const VIEWS: readonly View[] = ['projected', 'confirmed', 'estimate'];

export interface LineAmount {
  /** Null only where Notion shows a blank. The amount is then 0. */
  units: number | null;
  cents: number;
}

const NOBODY: Heads = { adults: 0, children: 0, babies: 0 };

function guestsIn(view: View, day: DayHeadcount | undefined): { heads: Heads; housed: number } {
  if (!day) return { heads: NOBODY, housed: 0 };
  if (view === 'estimate') return { heads: day.estimated, housed: day.housed.estimated };
  return { heads: day[view], housed: day.housed[view] };
}

/** The highest tier not above the count. Below the first tier, the first tier applies. */
export function tierCents(tiers: readonly PriceTier[], rule: PricingRule, guests: number): number {
  const own = tiers.filter((tier) => tier.rule === rule).sort((a, b) => a.minGuests - b.minGuests);
  const tier = own.findLast((one) => one.minGuests <= guests) ?? own[0];
  if (!tier) throw new BudgetError(`The budget can't be calculated: price_tiers has no rows for "${rule}".`);
  return tier.amountCents;
}

export function lineAmount(
  expense: ExpenseFacts,
  view: View,
  day: DayHeadcount | undefined,
  settings: { tiers: readonly PriceTier[]; assumptions: Assumptions; rules: CountingRules }
): LineAmount {
  const { heads, housed } = guestsIn(view, day);
  const minimum = expense.contractQty ?? 0;
  const rule = expense.pricingRule ?? 'Standard';

  if (expense.wedding === 'nyc' && expense.perGuestPrice && settings.rules.nycPerGuestLines === 'blank') {
    return { units: null, cents: 0 };
  }

  let units = 1;
  if (rule === 'Per housed guest') {
    units = housed;
  } else if (expense.perGuestPrice) {
    // The contract minimum is paid even if fewer guests come.
    const count = expense.adultOnly ? heads.adults : expense.childOnly ? heads.children : paidHeads(heads);
    units = Math.max(minimum, count);
  }

  if (expense.excluded) return { units, cents: 0 };
  if (rule.startsWith('Staff tiers')) {
    return { units, cents: tierCents(settings.tiers, rule, Math.max(minimum, paidHeads(heads))) };
  }
  const price = rule === 'Per housed guest' ? housedPriceCents(expense, settings.assumptions) : (expense.unitPriceCents ?? 0);
  // Quantities have two decimals: keep the product whole until the final division.
  return { units, cents: roundHalfUp((Math.round(units * 100) * price) / 100) };
}

/** A line's part of what its vendor has been paid, in proportion to its projected amount. */
export function vendorShareCents(amountCents: number, billedCents: number, paidCents: number): number {
  return billedCents <= 0 ? 0 : roundHalfUp((amountCents * paidCents) / billedCents);
}
