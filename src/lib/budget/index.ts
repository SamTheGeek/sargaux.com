/**
 * The wedding budget, worked out from stored facts. Nothing here is saved.
 *
 *   const budget = calculateBudget(await loadBudget(db));
 *   budget.france.overview.projectedCents
 *
 * Replaces Notion's formulas; `scripts/prove-budget.ts` shows the two agree.
 */
import { BudgetError } from './errors';
import { lineAmount, vendorShareCents, VIEWS, type LineAmount, type View } from './expenses';
import { countGuests, type Headcounts } from './headcounts';
import { roundHalfUp, sum } from './rounding';
import { PER_WEDDING_RULES, type CountingRules } from './rules';
import { CURRENCY, type BudgetInput, type Currency, type Wedding } from './types';

export * from './assumptions';
export * from './errors';
export * from './expenses';
export * from './guests';
export * from './headcounts';
export * from './rooms';
export * from './rules';
export * from './types';

export interface ExpenseResult extends Record<View, LineAmount> {
  id: string;
  /** This line's part of the vendor's payments. */
  vendorShareCents: number;
  /** Paid directly plus the vendor share. Negative on room lines: what guests have paid us back. */
  paidCents: number;
  /** Projected minus paid. Always 0 on an excluded line. */
  balanceCents: number;
}

export interface Totals {
  projectedCents: number;
  confirmedCents: number;
  estimateCents: number;
  paidCents: number;
  balanceCents: number;
}

export interface VendorResult {
  id: string;
  billedCents: number;
  paidCents: number;
  balanceCents: number;
  /** 0.416 = 41.6%. */
  percentPaid: number;
  /**
   * Payments that reach no expense line, so they are missing from category and
   * overview totals: a vendor with nothing billed, or a cent lost to rounding.
   */
  unallocatedCents: number;
}

export type BudgetLevel = 'no-budget' | 'nothing' | 'over' | 'close' | 'on-track';

export interface CategoryResult extends Totals {
  id: string;
  /** Null when none is set. New York has no budgets per category. */
  budgetCents: number | null;
  remainingCents: number;
  /** 1.13 = 113% of the budget. 0 without a budget. */
  percentUsed: number;
  level: BudgetLevel;
}

export interface WeddingBudget {
  wedding: Wedding;
  currency: Currency;
  expenses: Map<string, ExpenseResult>;
  vendors: Map<string, VendorResult>;
  categories: Map<string, CategoryResult>;
  overview: Totals;
  /** Money from guests for their rooms. Already taken off every total above. */
  rooms: Record<View, number> & { receivedCents: number };
}

export interface Budget extends Record<Wedding, WeddingBudget> {
  headcounts: Headcounts;
}

function total(lines: ExpenseResult[]): Totals {
  return {
    projectedCents: sum(lines.map((line) => line.projected.cents)),
    confirmedCents: sum(lines.map((line) => line.confirmed.cents)),
    estimateCents: sum(lines.map((line) => line.estimate.cents)),
    paidCents: sum(lines.map((line) => line.paidCents)),
    balanceCents: sum(lines.map((line) => line.balanceCents)),
  };
}

/** Shares an amount out by weight, to the cent. */
function splitCents(cents: number, weights: number[]): number[] {
  const whole = sum(weights);
  let left = cents;
  return weights.map((weight, i) => {
    const part = i === weights.length - 1 ? left : whole ? roundHalfUp((cents * weight) / whole) : 0;
    left -= part;
    return part;
  });
}

function budgetLevel(projected: number, budget: number | null): BudgetLevel {
  if (!budget) return projected > 0 ? 'no-budget' : 'nothing';
  if (projected > budget) return 'over';
  return projected * 10 > budget * 9 ? 'close' : 'on-track';
}

/** The wording of Notion's `Warning` column. */
export function warningText(category: CategoryResult): string {
  switch (category.level) {
    case 'no-budget':
      return '⚪ No budget set';
    case 'nothing':
      return '';
    case 'over':
      return `🔴 Over by €${roundHalfUp(-category.remainingCents / 100)}`;
    case 'close':
      return '🟡 Within 10%';
    case 'on-track':
      return '🟢 On track';
  }
}

function calculateWedding(
  input: BudgetInput,
  wedding: Wedding,
  headcounts: Headcounts,
  rules: CountingRules
): WeddingBudget {
  const settings = { tiers: input.tiers, assumptions: input.assumptions, rules };
  const expenses = input.expenses.filter((expense) => expense.wedding === wedding);
  const vendors = input.vendors.filter((vendor) => vendor.wedding === wedding);
  const vendorIds = new Set(vendors.map((vendor) => vendor.id));
  for (const expense of expenses) {
    const other = input.vendors.find((vendor) => vendor.id === expense.vendorId && vendor.wedding !== wedding);
    if (other) {
      throw new BudgetError(
        `"${expense.name}" and its vendor "${other.name}" belong to different weddings, so euros and dollars would mix.`
      );
    }
  }

  const amounts = new Map(
    expenses.map((expense) => {
      const day = expense.dayId ? headcounts.days.get(expense.dayId) : undefined;
      const [projected, confirmed, estimate] = VIEWS.map((view) => lineAmount(expense, view, day, settings));
      return [expense.id, { projected, confirmed, estimate }];
    })
  );
  const amountOf = (id: string) => amounts.get(id)?.projected.cents ?? 0;

  const billed = new Map<string, number>();
  for (const { id, vendorId } of expenses) {
    if (vendorId) billed.set(vendorId, (billed.get(vendorId) ?? 0) + amountOf(id));
  }
  const paid = new Map<string, number>();
  for (const { vendorId, amountCents } of input.payments) {
    if (vendorIds.has(vendorId)) paid.set(vendorId, (paid.get(vendorId) ?? 0) + amountCents);
  }

  const roomLines = expenses.filter((expense) => expense.pricingRule === 'Per housed guest' && !expense.excluded);
  const receivedCents =
    wedding === 'france'
      ? sum(input.guests.filter((guest) => rules.testGuests === 'count' || !guest.isTest).map((guest) => guest.roomPaidCents ?? 0))
      : 0;
  const received = splitCents(receivedCents, roomLines.map((line) => Math.abs(amountOf(line.id))));

  const results = expenses.map((expense): ExpenseResult => {
    const amount = amounts.get(expense.id)!;
    const share =
      expense.vendorId && !expense.excluded
        ? vendorShareCents(amount.projected.cents, billed.get(expense.vendorId) ?? 0, paid.get(expense.vendorId) ?? 0)
        : 0;
    const paidCents = (expense.paidDirectlyCents ?? 0) + share - (received[roomLines.indexOf(expense)] ?? 0);
    return {
      id: expense.id,
      ...amount,
      vendorShareCents: share,
      paidCents,
      balanceCents: expense.excluded ? 0 : amount.projected.cents - paidCents,
    };
  });

  const linesWhere = (match: (expense: (typeof expenses)[number]) => boolean) =>
    results.filter((_, position) => match(expenses[position]));

  return {
    wedding,
    currency: CURRENCY[wedding],
    expenses: new Map(results.map((line) => [line.id, line])),
    vendors: new Map(
      vendors.map(({ id }) => {
        const billedCents = billed.get(id) ?? 0;
        const paidCents = paid.get(id) ?? 0;
        const shared = sum(linesWhere((expense) => expense.vendorId === id).map((line) => line.vendorShareCents));
        return [
          id,
          {
            id,
            billedCents,
            paidCents,
            balanceCents: billedCents - paidCents,
            percentPaid: billedCents > 0 ? roundHalfUp((paidCents * 1000) / billedCents) / 1000 : 0,
            unallocatedCents: paidCents - shared,
          },
        ];
      })
    ),
    categories: new Map(
      input.categories.map((category) => {
        const totals = total(linesWhere((expense) => expense.categoryId === category.id));
        const budgetCents = wedding === 'france' ? category.franceBudgetCents : null;
        return [
          category.id,
          {
            id: category.id,
            ...totals,
            budgetCents,
            remainingCents: (budgetCents ?? 0) - totals.projectedCents,
            percentUsed: budgetCents ? roundHalfUp((totals.projectedCents * 100) / budgetCents) / 100 : 0,
            level: budgetLevel(totals.projectedCents, budgetCents),
          },
        ];
      })
    ),
    // Every line, including any without a category.
    overview: total(results),
    rooms: {
      ...(Object.fromEntries(
        VIEWS.map((view) => [view, -sum(roomLines.map((line) => amounts.get(line.id)![view].cents))])
      ) as Record<View, number>),
      receivedCents,
    },
  };
}

export function calculateBudget(input: BudgetInput, rules: CountingRules = PER_WEDDING_RULES): Budget {
  const headcounts = countGuests(input, rules);
  return {
    headcounts,
    nyc: calculateWedding(input, 'nyc', headcounts, rules),
    france: calculateWedding(input, 'france', headcounts, rules),
  };
}
