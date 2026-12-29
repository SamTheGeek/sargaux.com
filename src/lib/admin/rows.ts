/** Reads for the list-and-edit screens. Writes go through `recordStore`. */
import { asc, eq, getTableName, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { getDb, type Executor } from '../../db/client';
import * as schema from '../../db/schema';
import { isUuid } from '../store/changes';
import { fullName } from '../store/snapshot';
import { SCREENS, textTitle, WEDDING_LABEL, type Option, type ScreenTable } from './tables';

export type Row = Record<string, unknown>;

// Drizzle can't type a table chosen at run time. Names only ever come from SCREENS.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dynamic = (table: ScreenTable): any => schema[table];

/** `planningPages` → `planning_pages`, as history and file entries store it. */
export const sqlName = (table: ScreenTable): string => getTableName(dynamic(table) as PgTable);
const BY_SQL_NAME = new Map((Object.keys(SCREENS) as ScreenTable[]).map((table) => [sqlName(table), table]));
export const screenFor = (name: string): ScreenTable | undefined => BY_SQL_NAME.get(name);

export const keyColumn = (table: ScreenTable): string => (['budgetAssumptions', 'siteText'].includes(table) ? 'key' : 'id');

const ORDER: Partial<Record<ScreenTable, string[]>> = {
  guests: ['lastName', 'firstName'],
  households: ['label'],
  events: ['date', 'name'],
  days: ['sortOrder', 'date'],
  budgetCategories: ['sortOrder', 'name'],
  payments: ['paidOn', 'title'],
  priceTiers: ['rule', 'minGuests'],
  budgetAssumptions: ['label'],
  siteText: ['key'],
  planningPages: ['sortOrder', 'title'],
  gifts: ['receivedDate', 'name'],
};

export async function listRows(table: ScreenTable, { removed = false } = {}, db: Executor = getDb()): Promise<Row[]> {
  const source = dynamic(table);
  const query = db.select().from(source).$dynamic();
  if (source.removedAt) query.where(removed ? isNotNull(source.removedAt) : isNull(source.removedAt));
  else if (removed) return [];
  const order: SQL[] = (ORDER[table] ?? ['name']).map((column) => asc(source[column]));
  return query.orderBy(...order, asc(source[keyColumn(table)]));
}

/** One row, removed or not. Null for an ID that can't exist. */
export async function getRow(table: ScreenTable, id: string | undefined, db: Executor = getDb()): Promise<Row | null> {
  if (!id || (keyColumn(table) === 'id' && !isUuid(id))) return null;
  const source = dynamic(table);
  const [row] = await db.select().from(source).where(eq(source[keyColumn(table)], id));
  return row ?? null;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** What to call one row, in lists, previews and history. */
export function rowTitle(table: ScreenTable, row: Row): string {
  const title =
    table === 'guests'
      ? fullName(row as Parameters<typeof fullName>[0])
      : table === 'priceTiers'
        ? `${text(row.rule)}, from ${row.minGuests}`
        : table === 'siteText'
          ? textTitle(row.key as string)
          : text(row.name) || text(row.title) || text(row.label);
  return title || `Untitled ${SCREENS[table].one}`;
}

/** Titles for a set of rows, removed ones included. */
export async function rowTitles(table: ScreenTable, ids: string[], db: Executor = getDb()): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const source = dynamic(table);
  const key = keyColumn(table);
  const rows: Row[] = await db.select().from(source).where(inArray(source[key], [...new Set(ids)]));
  return new Map(rows.map((row) => [row[key] as string, rowTitle(table, row)]));
}

/** Rows another row can point to, for a drop-down. */
export async function refOptions(table: ScreenTable): Promise<Option[]> {
  const rows = await listRows(table);
  const labels = table === 'households' ? await householdLabels() : null;
  return rows.map((row) => {
    const wedding = row.wedding as keyof typeof WEDDING_LABEL | null | undefined;
    const title = labels?.get(row.id as string) ?? rowTitle(table, row);
    return { value: row.id as string, label: wedding ? `${title} (${WEDDING_LABEL[wedding]})` : title };
  });
}

/** "Label: everyone in it", so two households with one label can be told apart. */
export async function householdLabels(): Promise<Map<string, string>> {
  const members = Map.groupBy(await listRows('guests'), (guest) => guest.householdId as string);
  return new Map(
    (await listRows('households')).map((row) => {
      const people = (members.get(row.id as string) ?? []).map((guest) => rowTitle('guests', guest)).join(', ');
      return [row.id as string, [text(row.label), people || 'nobody'].filter(Boolean).join(': ')];
    })
  );
}

/** Every value a text or list column already holds. */
export function valuesInUse(rows: Row[], column: string): string[] {
  const values = rows.flatMap((row) => row[column] as string | string[] | null).filter((value): value is string => Boolean(value));
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export interface FileEntry {
  id: string;
  name: string;
  path: string | null;
  url: string | null;
  notes: string;
  updatedAt: Date;
}

export async function filesOf(table: ScreenTable, id: string): Promise<FileEntry[]> {
  const { fileLinks } = schema;
  return getDb()
    .select()
    .from(fileLinks)
    .where(sql`${fileLinks.ownerTable} = ${sqlName(table)} and ${fileLinks.ownerId} = ${id} and ${fileLinks.removedAt} is null`)
    .orderBy(asc(fileLinks.name));
}
