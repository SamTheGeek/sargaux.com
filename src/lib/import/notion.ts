/**
 * The shape of a full Notion export (`scripts/export-notion.mjs`) and the only
 * functions that read a value out of it.
 *
 * Text is returned exactly as stored: no trimming, no tidying. A column that is
 * missing or has changed type throws, because a quiet blank would look like data.
 */
export interface NotionText {
  type?: string;
  plain_text: string;
  href?: string | null;
  annotations?: Partial<Record<'bold' | 'italic' | 'strikethrough' | 'underline' | 'code', boolean>>;
}

interface Option {
  name: string;
}
export interface NotionDate {
  start: string;
  end: string | null;
}
export type NotionPlace = Record<string, unknown> & { address?: string | null; name?: string | null };

export type NotionProp =
  | { type: 'title'; title: NotionText[] }
  | { type: 'rich_text'; rich_text: NotionText[] }
  | { type: 'select'; select: Option | null }
  | { type: 'status'; status: Option | null }
  | { type: 'multi_select'; multi_select: Option[] }
  | { type: 'checkbox'; checkbox: boolean }
  | { type: 'number'; number: number | null }
  | { type: 'date'; date: NotionDate | null }
  | { type: 'email'; email: string | null }
  | { type: 'url'; url: string | null }
  | { type: 'place'; place: NotionPlace | null }
  | { type: 'relation'; relation: { id: string }[]; has_more?: boolean }
  | { type: 'files'; files: { name: string }[] }
  | { type: 'formula'; formula: Record<string, unknown> & { type: string } }
  | { type: 'rollup'; rollup: Record<string, unknown> & { type: string } };

export interface NotionParent {
  type: string;
  database_id?: string;
  page_id?: string;
  block_id?: string;
}
export interface NotionRow {
  object?: string;
  id: string;
  created_time: string;
  last_edited_time: string;
  parent: NotionParent;
  properties: Record<string, NotionProp>;
}
export interface NotionBlock {
  id: string;
  type: string;
  children?: NotionBlock[];
  [key: string]: unknown;
}
export interface NotionPage {
  page: NotionRow;
  blocks: NotionBlock[];
}
export interface NotionColumn {
  type: string;
  formula?: { expression: string };
}
export interface NotionDatabase {
  schema: { id: string; title: NotionText[]; properties: Record<string, NotionColumn> };
  rows: NotionRow[];
}
export interface ExportedFile {
  ownerId: string;
  name: string;
  path?: string;
  bytes?: number;
}
export interface NotionExport {
  exportedAt: string;
  /** By trimmed title. */
  databases: Record<string, NotionDatabase>;
  /** By page ID. */
  pages: Record<string, NotionPage>;
  files: ExportedFile[];
  problems: { kind: string; id: string; title?: string; message: string }[];
}

export const joinText = (parts: NotionText[]) => parts.map((part) => part.plain_text).join('');

type PropOf<T extends NotionProp['type']> = Extract<NotionProp, { type: T }>;

export function prop<T extends NotionProp['type']>(row: NotionRow, column: string, type: T): PropOf<T> {
  const value = row.properties[column];
  if (!value) throw new Error(`Column "${column}" is missing on ${row.id}.`);
  if (value.type !== type) throw new Error(`Column "${column}" on ${row.id} is ${value.type}, expected ${type}.`);
  return value as PropOf<T>;
}

export function parts(row: NotionRow, column: string): NotionText[] {
  const value = row.properties[column];
  if (value?.type === 'title') return value.title;
  return prop(row, column, 'rich_text').rich_text;
}
export const text = (row: NotionRow, column: string) => joinText(parts(row, column));
export const textOrNull = (row: NotionRow, column: string) => text(row, column) || null;
/** One entry per line. `lines(x).join('\n')` is always the original text. */
export const lines = (row: NotionRow, column: string) => {
  const value = text(row, column);
  return value === '' ? [] : value.split('\n');
};
export const select = (row: NotionRow, column: string) => prop(row, column, 'select').select?.name ?? null;
export const status = (row: NotionRow, column: string) => prop(row, column, 'status').status?.name ?? null;
export const multi = (row: NotionRow, column: string) =>
  prop(row, column, 'multi_select').multi_select.map((option) => option.name);
export const checked = (row: NotionRow, column: string) => prop(row, column, 'checkbox').checkbox;
export const number = (row: NotionRow, column: string) => prop(row, column, 'number').number;
export const relation = (row: NotionRow, column: string) => {
  const value = prop(row, column, 'relation');
  if (value.has_more) throw new Error(`"${column}" on ${row.id} was cut short in the export.`);
  return value.relation.map((item) => item.id);
};
export const single = (row: NotionRow, column: string) => {
  const ids = relation(row, column);
  if (ids.length > 1) throw new Error(`"${column}" on ${row.id} has ${ids.length} links, but only one can be stored.`);
  return ids[0] ?? null;
};
/** A plain day. Throws rather than dropping a time or an end date. */
export const day = (row: NotionRow, column: string) => {
  const value = prop(row, column, 'date').date;
  if (!value) return null;
  if (value.end || value.start.length !== 10) throw new Error(`"${column}" on ${row.id} is not a single plain date.`);
  return value.start;
};

export function titleOf(row: NotionRow): string {
  const title = Object.values(row.properties).find((value) => value.type === 'title');
  return title?.type === 'title' ? joinText(title.title) : '';
}

export function database(data: NotionExport, name: string): NotionDatabase {
  const found = data.databases[name];
  if (!found) throw new Error(`The export has no "${name}" database.`);
  return found;
}
export const rowsOf = (data: NotionExport, name: string) => database(data, name).rows;

/** Any property as ordinary JSON, for the estimate archive. Never keeps signed file links, which expire. */
export function plainValue(value: NotionProp): unknown {
  switch (value.type) {
    case 'title':
      return joinText(value.title);
    case 'rich_text':
      return joinText(value.rich_text);
    case 'select':
      return value.select?.name ?? null;
    case 'status':
      return value.status?.name ?? null;
    case 'multi_select':
      return value.multi_select.map((option) => option.name);
    case 'relation':
      return value.relation.map((item) => item.id);
    case 'files':
      return value.files.map((file) => file.name);
    case 'date':
      return value.date && { start: value.date.start, end: value.date.end };
    case 'formula':
      return value.formula[value.formula.type] ?? null;
    case 'rollup': {
      const inner = value.rollup[value.rollup.type];
      return Array.isArray(inner) ? inner.map((item) => plainValue(item as NotionProp)) : (inner ?? null);
    }
    case 'checkbox':
      return value.checkbox;
    case 'number':
      return value.number;
    case 'email':
      return value.email;
    case 'url':
      return value.url;
    case 'place':
      return value.place;
  }
}
