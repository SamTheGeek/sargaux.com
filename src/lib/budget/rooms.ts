/** What each guest pays back for sleeping at the Village, by the budget's own prices. */
import { nightOf } from './headcounts';
import { roundHalfUp } from './rounding';
import type { Assumptions, BudgetInput, DayFacts, ExpenseFacts, GuestFacts } from './types';

/** Negative: money coming back. A price on the expense itself is ignored: `/admin/housing` is the one place to set it. */
export const housedPriceCents = (assumptions: Pick<Assumptions, 'nightlyRepayment'>): number => -roundHalfUp(assumptions.nightlyRepayment * 100);

export type NightPrices = Record<'friday' | 'saturday', number>;

/** Only what the prices depend on, so they can be worked out without the rest of the budget. */
export interface NightPriceInput {
  days: DayFacts[];
  expenses: Pick<ExpenseFacts, 'dayId' | 'pricingRule' | 'excluded'>[];
  assumptions: Pick<BudgetInput['assumptions'], 'nightlyRepayment'>;
}

export function nightPrices(input: NightPriceInput): NightPrices {
  const prices: NightPrices = { friday: 0, saturday: 0 };
  for (const expense of input.expenses) {
    const day = input.days.find((one) => one.id === expense.dayId);
    const night = day && nightOf(day);
    if (night && expense.pricingRule === 'Per housed guest' && !expense.excluded) prices[night] -= housedPriceCents(input.assumptions);
  }
  return prices;
}

export interface GuestRoom {
  owedCents: number;
  paidCents: number;
  /** Coming and may need a bed, but they haven't said which nights. */
  unknown: boolean;
}

/** `coming` is whether they said yes to France. Babies never pay. */
export function guestRoom(
  guest: Pick<GuestFacts, 'isBaby' | 'isStaff' | 'stayingFriday' | 'stayingSaturday' | 'roomPaidCents' | 'nightsUnknown'>,
  prices: NightPrices,
  coming: boolean
): GuestRoom {
  const pays = coming && !guest.isBaby && !guest.isStaff;
  return {
    owedCents: pays ? (guest.stayingFriday ? prices.friday : 0) + (guest.stayingSaturday ? prices.saturday : 0) : 0,
    paidCents: guest.roomPaidCents ?? 0,
    unknown: pays && guest.nightsUnknown === true,
  };
}
