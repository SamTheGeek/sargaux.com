/** The budget and gifts, as the screens need them. */
import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { giftGuests, guests } from '../../db/schema';
import { BudgetError, calculateBudget, type Budget, type BudgetInput, type CategoryResult } from '../budget';
import { loadBudget } from '../budget/load';
import { fullName } from '../store/snapshot';
import { money } from './format';

/** Settings that can't be right stop the calculation. The screens say which, so it can be fixed. */
export type BudgetView = { input: BudgetInput; budget: Budget; problem?: undefined } | { problem: string };

export async function viewBudget(): Promise<BudgetView> {
  try {
    const input = await loadBudget(getDb());
    return { input, budget: calculateBudget(input) };
  } catch (error) {
    // The budget code's own messages. Anything else, such as no database, is not about the data.
    if (error instanceof BudgetError) return { problem: error.message };
    throw error;
  }
}

/** New York has no budget per category, so there is nothing to compare with. */
export function levelText(category: CategoryResult): string {
  switch (category.level) {
    case 'over':
      return `Over by ${money(-category.remainingCents, 'EUR')}`;
    case 'close':
      return 'Within 10% of the budget';
    case 'on-track':
      return 'On track';
    case 'no-budget':
      return 'No budget set';
    case 'nothing':
      return '';
  }
}

/** Who gave each gift. */
export async function giversByGift(): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await getDb()
    .select({ giftId: giftGuests.giftId, guest: guests })
    .from(giftGuests)
    .innerJoin(guests, eq(guests.id, giftGuests.guestId))
    .where(and(isNull(giftGuests.removedAt), isNull(guests.removedAt)));
  const givers = new Map<string, { id: string; name: string }[]>();
  for (const { giftId, guest } of rows) {
    givers.set(giftId, [...(givers.get(giftId) ?? []), { id: guest.id, name: fullName(guest) }]);
  }
  return givers;
}
