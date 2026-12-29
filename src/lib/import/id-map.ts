/**
 * For returning to Postgres after a rollback to Notion.
 *
 * `scripts/copy-back-to-notion.ts` makes a Notion page for each row that was
 * created in Postgres, and records which is which in `notion-id-map.json`. The
 * page's ID differs from the row's, so without that file an import would add
 * the same guest a second time.
 *
 * Guests, events and days get their Postgres ID back everywhere in the export
 * before anything reads it. Response pages keep their own ID: one submission can
 * have a page per household, so `apply.ts` looks up which submission each repeats.
 */
import type { NotionExport } from './notion';

const ROW_TABLES = ['days', 'events', 'guests'] as const;
type RowTable = (typeof ROW_TABLES)[number];
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
const isUuid = (value: unknown): value is string => typeof value === 'string' && value.replace(UUID, '') === '' && value.length === 36;

export interface IdMap {
  /** Notion page → Postgres row. */
  rows: Map<string, { table: RowTable; id: string }>;
  /** Notion response page → the submission it was made from. */
  submissions: Map<string, string>;
}

/** Reads the file as the copy script writes it: `{ guests: { "<row>": "<page>" }, …, responses: { "<household>:<submission>": "<page>" } }`. */
export function readIdMap(input: unknown): IdMap {
  const fail = (problem: string): never => {
    throw new Error(`ID map: ${problem}`);
  };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('must be the notion-id-map.json made by the copy script.');
  const tables = [...ROW_TABLES, 'responses'];
  const file = input as Record<string, unknown>;
  const wrong = [...Object.keys(file).filter((key) => !tables.includes(key)), ...tables.filter((key) => !file[key] || typeof file[key] !== 'object')];
  if (wrong.length) fail(`expected exactly ${tables.join(', ')}. Check: ${wrong.join(', ')}.`);

  const map: IdMap = { rows: new Map(), submissions: new Map() };
  const pages = new Set<string>();
  const rowIds = new Set<string>();
  for (const table of tables) {
    for (const [key, page] of Object.entries(file[table] as Record<string, unknown>)) {
      const parts = key.split(':');
      if (!isUuid(page) || !parts.every(isUuid) || parts.length !== (table === 'responses' ? 2 : 1)) fail(`"${key}" in ${table} is not a pair of IDs.`);
      if (pages.has(page as string)) fail(`page ${page as string} is recorded for two rows.`);
      pages.add(page as string);
      if (table === 'responses') {
        map.submissions.set(page as string, parts[1]);
        continue;
      }
      if (rowIds.has(key)) fail(`row ${key} is in two tables.`);
      rowIds.add(key);
      map.rows.set(page as string, { table: table as RowTable, id: key });
    }
  }
  return map;
}

/** Puts Postgres IDs in place of page IDs in every key and value, including the JSON inside `Details`. */
export function withRowIds<T>(input: T, map: IdMap): T {
  const swap = (value: string) => value.replace(UUID, (id) => map.rows.get(id)?.id ?? id);
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return swap(value);
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== 'object' || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const name = swap(key);
      if (Object.hasOwn(out, name)) throw new Error(`ID map: ${name} appears twice, once by its Notion page and once by its Postgres row.`);
      out[name] = walk(item);
    }
    return out;
  };
  return walk(input) as T;
}

/** `withRowIds` for the export. Refuses one that has a second page for a mapped row. */
export function exportWithRowIds(data: NotionExport, map: IdMap): NotionExport {
  for (const [page, { table, id }] of map.rows) {
    if (page !== id && data.pages[id]) throw new Error(`ID map: two Notion pages, ${page} and ${id}, stand for one row in ${table}.`);
  }
  return withRowIds(data, map);
}
