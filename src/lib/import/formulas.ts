/**
 * The budget numbers that exist only inside Notion formulas. They are read from
 * the formulas rather than retyped, so a wrong number can't slip in unnoticed.
 */
import type { NotionExport } from './notion';
import { database, number, rowsOf, select } from './notion';

export interface Tier {
  rule: string;
  minGuests: number;
  amount: number;
}

/** Reads `if(g >= 105, 5450, 4650)`, nested, and added to plain numbers. */
function parseTierExpression(source: string): { at: (guests: number) => number; steps: number[] } {
  let rest = source;
  const steps: number[] = [];
  const take = (pattern: RegExp) => {
    const match = rest.match(pattern);
    if (!match) return null;
    rest = rest.slice(match[0].length);
    return match;
  };
  const need = (pattern: RegExp) => {
    const match = take(pattern);
    if (!match) throw new Error(`Can't read the staff cost formula at "${rest.slice(0, 40)}".`);
    return match;
  };
  function term(): (guests: number) => number {
    const plain = take(/^\s*(\d+(?:\.\d+)?)/);
    if (plain) return () => Number(plain[1]);
    const step = Number(need(/^\s*if\(\s*g\s*>=\s*(\d+)\s*,/)[1]);
    steps.push(step);
    const above = sum();
    need(/^\s*,/);
    const below = sum();
    need(/^\s*\)/);
    return (guests) => (guests >= step ? above(guests) : below(guests));
  }
  function sum(): (guests: number) => number {
    let total = term();
    while (take(/^\s*\+/)) {
      const [left, right] = [total, term()];
      total = (guests) => left(guests) + right(guests);
    }
    return total;
  }
  return { at: sum(), steps };
}

export function tiersFrom(expression: string): Tier[] {
  const tiers: Tier[] = [];
  for (const match of expression.matchAll(/r\s*==\s*"(Staff tiers \([^)]+\))"\s*,/g)) {
    const { at, steps } = parseTierExpression(expression.slice(match.index + match[0].length));
    for (const minGuests of [0, ...new Set(steps)].sort((a, b) => a - b)) {
      tiers.push({ rule: match[1], minGuests, amount: at(minGuests) });
    }
  }
  return tiers;
}

function formula(data: NotionExport, databaseName: string, column: string): string {
  const expression = database(data, databaseName).schema.properties[column]?.formula?.expression;
  if (!expression) throw new Error(`"${databaseName}" has no "${column}" formula.`);
  return expression;
}

function only(values: number[], what: string): number {
  const distinct = [...new Set(values)];
  if (distinct.length !== 1) throw new Error(`Expected one value for ${what}, found: ${distinct.join(', ') || 'none'}.`);
  return distinct[0];
}
const numbersIn = (source: string, pattern: RegExp) => [...source.matchAll(pattern)].map((match) => Number(match[1]));

export interface BudgetConstants {
  tiers: Tier[];
  /** By day name. */
  bedCaps: Record<string, number>;
  assumptions: { turnout: number; nightlyRepayment: number; franceNights: number; otherNights: number };
}

export function readBudgetConstants(data: NotionExport): BudgetConstants {
  const amounts = ['Amount', 'Confirmed Amount', 'Est Amount'].map((column) =>
    tiersFrom(formula(data, 'Wedding Expenses FRANCE', column))
  );
  if (amounts.some((tiers) => JSON.stringify(tiers) !== JSON.stringify(amounts[0]))) {
    throw new Error('The staff cost brackets differ between Amount, Confirmed Amount and Est Amount.');
  }
  if (!amounts[0].length) throw new Error('No staff cost brackets found in the Amount formula.');

  const housed = formula(data, 'Wedding Timeline', 'Est Housed');
  const bedCaps = Object.fromEntries(
    [...housed.matchAll(/prop\("Event"\)\s*==\s*"([^"]+)"\s*,\s*(\d+)/g)].map((match) => [match[1], Number(match[2])])
  );

  const turnout = only(
    [
      ...numbersIn(formula(data, 'Wedding Timeline', 'Est Adults (75%)'), /\*\s*([\d.]+)/g),
      ...numbersIn(formula(data, 'Wedding Timeline', 'Est Children (75%)'), /\*\s*([\d.]+)/g),
      ...numbersIn(housed, /\*\s*([\d.]+)/g),
    ],
    'turnout'
  );

  const weight = formula(data, 'Guest List', 'Est Night Weight').match(
    /prop\("Country"\)\s*==\s*"FRANCE"\s*,\s*([\d.]+)\s*,\s*([\d.]+)/
  );
  if (!weight) throw new Error('Can\'t read the nights each guest stays from "Est Night Weight".');
  // The formula holds the share of each night; the plan speaks of nights out of two.
  const nights = Object.keys(bedCaps).length;

  const repayment = only(
    rowsOf(data, 'Wedding Expenses FRANCE')
      .filter((row) => select(row, 'Pricing Rule') === 'Per housed guest')
      .map((row) => -(number(row, 'Unit Price') ?? 0)),
    'the nightly repayment'
  );

  return {
    tiers: amounts[0],
    bedCaps,
    assumptions: {
      turnout,
      nightlyRepayment: repayment,
      franceNights: Number(weight[1]) * nights,
      otherNights: Number(weight[2]) * nights,
    },
  };
}
