/** Describing rows of any table to a person: a label, and what changed. */
import { textTitle } from '../admin/tables';
import { eq, inArray } from 'drizzle-orm';
import type { Executor, Tx } from '../../db/client';
import { auditLog } from '../../db/schema';
import { hash, isTableName, isUuid, lockRow, TABLES, toJson, type GuestRow, type Row, type TableName } from '../store/changes';
import type { ChangePreview, EditableTable } from '../store/contract';
import { fullName } from '../store/snapshot';
import { clip } from './tool';

/** `budgetCategories` in code is `budget_categories` in SQL and in the audit log. */
export function sqlName(table: EditableTable): TableName {
  const name = table.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  if (!isTableName(name)) throw new Error(`Unknown table ${table}`);
  return name;
}

export function labelOf(name: string, row: Row): string {
  if (name === 'guests') return fullName(row as GuestRow);
  if (name === 'site_text' || name === 'siteText') return textTitle(String(row.key));
  return String(row.name ?? row.title ?? row.label ?? row.rule ?? '') || name;
}

type Named = { tableName: string; rowKey: string };

/** Labels by `table|key`. Joined tables are labelled by their guest. */
export async function labelsFor(db: Executor, entries: Named[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const wanted = new Map<string, { id: string; entry: Named }[]>();
  for (const entry of entries) {
    const joined = ['rsvp_answers', 'rsvp_event_choices'].includes(entry.tableName);
    const table = joined ? 'guests' : entry.tableName;
    if (!isTableName(table) || TABLES[table].keys.length !== 1) continue;
    const id = joined ? entry.rowKey.split(':')[0] : entry.rowKey;
    wanted.set(table, [...(wanted.get(table) ?? []), { id, entry }]);
  }
  for (const [table, list] of wanted) {
    const { table: source, keys } = TABLES[table as TableName];
    // Drizzle can't type a table chosen at run time. The name comes from TABLES.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const column = (source as any)[keys[0]];
    const rows = (await db.select().from(source).where(inArray(column, [...new Set(list.map((item) => item.id))]))) as Row[];
    const byId = new Map(rows.map((row) => [String(row[keys[0]]), labelOf(table, row)]));
    for (const { id, entry } of list) labels.set(`${entry.tableName}|${entry.rowKey}`, byId.get(id) ?? '');
  }
  return labels;
}

/** Shown only when someone asks for contact details. `payload` is the whole request, addresses included. */
const PRIVATE = new Set(['email', 'mailingAddress', 'mailingPlace', 'apartment', 'payload']);

export function shownValues(values: Row | null, withContact: boolean, max = 200): Row | null {
  if (!values) return null;
  return Object.fromEntries(
    Object.entries(values).map(([column, value]) => {
      if (!withContact && PRIVATE.has(column) && value !== null) return [column, '(hidden)'];
      if (typeof value === 'string') return [column, clip(value, max)];
      const written = JSON.stringify(value) ?? 'null';
      return [column, written.length > max ? clip(written, max) : value];
    })
  );
}

/** What a batch did, read back from its own history. Contact details stay hidden, unless the new ones are what needs checking. */
export async function batchRows(db: Executor, batchId: string, showNewContact = false): Promise<ChangePreview['rows']> {
  const entries = await db.select().from(auditLog).where(eq(auditLog.batchId, batchId)).orderBy(auditLog.id);
  const labels = await labelsFor(db, entries);
  return entries.map((entry) => ({
    table: entry.tableName,
    key: entry.rowKey,
    label: labels.get(`${entry.tableName}|${entry.rowKey}`) ?? '',
    before: shownValues(entry.before, false),
    after: shownValues(entry.after, showNewContact),
  }));
}

/** Locks the rows and hashes all of each one, so any edit in between is noticed. */
export async function fingerprintRows(tx: Tx, table: EditableTable, ids: string[]): Promise<string> {
  const name = sqlName(table);
  // Assumptions are the one table with written keys. Any other ID the database can't
  // read is skipped here, and refused by the store with a clear message.
  const keys = table === 'budgetAssumptions' ? ids : ids.filter(isUuid).map((id) => id.toLowerCase());
  const rows = [];
  for (const key of [...new Set(keys)].sort()) rows.push(toJson(await lockRow(tx, name, key)));
  return hash(rows);
}
