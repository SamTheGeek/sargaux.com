/**
 * Keeps the budget calculable, whichever way a row changes: created, edited, in
 * bulk, removed, restored or undone. `ChangeBatch` calls this for every change.
 */
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Tx } from '../../db/client';
import { days, events, expenses, payments, vendors } from '../../db/schema';
import { calculateBudget } from '../budget';
import { BudgetError } from '../budget/errors';
import { loadBudget } from '../budget/load';
import { InvalidChangeError } from './errors';

const TABLES = new Set([
  'days', 'events', 'budget_categories', 'vendors', 'expenses', 'payments', 'price_tiers', 'budget_assumptions',
]);

export const affectsBudget = (table: string, columns: string[]): boolean =>
  TABLES.has(table) && columns.some((column) => column !== 'notes');

/** Why there is no budget right now, or null. */
export async function budgetProblem(tx: Tx): Promise<string | null> {
  try {
    calculateBudget(await loadBudget(tx));
    return null;
  } catch (error) {
    if (error instanceof BudgetError) return error.message;
    throw error;
  }
}

interface Change {
  tableName: string;
  rowKey: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** New York is in dollars and France in euros, so nothing may link one to the other. */
export async function requireOneWedding(tx: Tx, changes: Change[]): Promise<void> {
  const linking = (change: Change) => ['wedding', 'vendorId', 'dayId', 'removedAt'].some((column) => column in (change.after ?? {}));
  const ids = (table: string) => changes.filter((change) => change.tableName === table && linking(change)).map((change) => change.rowKey);
  const refuse = (what: string, name: string, other: string, otherName: string): never => {
    throw new InvalidChangeError(
      `The ${what} "${name}" and its ${other} "${otherName}" would belong to different weddings, so euros and dollars would mix. Change the link first.`
    );
  };

  const expenseIds = ids('expenses');
  const vendorIds = ids('vendors');
  const dayIds = ids('days');
  const eventIds = ids('events');
  if (expenseIds.length + vendorIds.length > 0) {
    const [row] = await tx
      .select({ name: expenses.name, vendor: vendors.name })
      .from(expenses)
      .innerJoin(vendors, eq(vendors.id, expenses.vendorId))
      .where(
        and(
          ne(expenses.wedding, vendors.wedding), isNull(expenses.removedAt), isNull(vendors.removedAt),
          or(inArray(expenses.id, expenseIds), inArray(vendors.id, vendorIds))
        )
      )
      .limit(1);
    if (row) refuse('expense', row.name, 'vendor', row.vendor);
  }
  for (const [table, what, own] of [[expenses, 'expense', expenseIds], [events, 'event', eventIds]] as const) {
    if (own.length + dayIds.length === 0) continue;
    const [row] = await tx
      .select({ name: table.name, day: days.name })
      .from(table)
      .innerJoin(days, eq(days.id, table.dayId))
      .where(
        and(
          ne(table.wedding, days.wedding), isNull(table.removedAt), isNull(days.removedAt),
          or(inArray(table.id, own), inArray(days.id, dayIds))
        )
      )
      .limit(1);
    if (row) refuse(what, row.name, 'day', row.day);
  }

  // A payment has no wedding of its own: its currency is its vendor's.
  const moved = changes.filter(({ tableName, before, after }) => tableName === 'payments' && before?.vendorId && after?.vendorId);
  for (const { before, after } of moved) {
    const both = await tx.select({ wedding: vendors.wedding }).from(vendors).where(inArray(vendors.id, [before!.vendorId, after!.vendorId] as string[]));
    if (new Set(both.map((row) => row.wedding)).size > 1) {
      throw new InvalidChangeError('Those vendors belong to different weddings, so the payment would change currency. Add a new payment instead.');
    }
  }
  const switched = changes
    .filter(({ tableName, before, after }) => tableName === 'vendors' && before?.wedding && after?.wedding)
    .map((change) => change.rowKey);
  if (switched.length > 0) {
    // Removed ones too, since they can come back.
    const [paid] = await tx.select({ id: payments.id }).from(payments).where(inArray(payments.vendorId, switched)).limit(1);
    if (paid) throw new InvalidChangeError('This vendor has payments, which would change currency. Add a new vendor for the other wedding instead.');
  }
}
