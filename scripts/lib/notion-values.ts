/** Reads, compares and writes one Notion property value at a time. */
import { toRichTextItems } from '../../src/lib/notion';
import type { NotionPage } from './notion-api';

export interface Place {
  lat: number;
  lon: number;
  address: string;
  name?: string | null;
  google_place_id?: string | null;
  aws_place_id?: string | null;
}

export type Value =
  | { kind: 'title' | 'text' | 'lines' | 'email' | 'select' | 'status' | 'day' | 'time'; value: string }
  | { kind: 'multi' | 'relation'; value: string[] }
  | { kind: 'checkbox'; value: boolean }
  | { kind: 'place'; value: Place | null }
  | { kind: 'details'; value: Record<string, unknown> };

export type Kind = Value['kind'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

const joined = (parts: Raw) => (parts ?? []).map((part: Raw) => part.plain_text ?? part.text?.content ?? '').join('');

/** What a page holds now, in the same shape as the value we would write. */
export function read(page: NotionPage | undefined, property: string, kind: Kind): Value {
  const raw: Raw = page?.properties[property];
  switch (kind) {
    case 'title':
      return { kind, value: joined(raw?.title) };
    case 'text':
    case 'lines':
      return { kind, value: joined(raw?.rich_text) };
    case 'email':
      return { kind, value: raw?.email ?? '' };
    case 'select':
      return { kind, value: raw?.select?.name ?? '' };
    case 'status':
      return { kind, value: raw?.status?.name ?? '' };
    case 'day':
    case 'time':
      return { kind, value: raw?.date?.start ?? '' };
    case 'multi':
      return { kind, value: (raw?.multi_select ?? []).map((option: Raw) => option.name) };
    case 'relation':
      return { kind, value: (raw?.relation ?? []).map((item: Raw) => item.id) };
    case 'checkbox':
      return { kind, value: raw?.checkbox === true };
    case 'place':
      return { kind, value: raw?.place ?? null };
    case 'details':
      try {
        const parsed: unknown = JSON.parse(joined(raw?.rich_text) || '{}');
        return { kind, value: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {} };
      } catch {
        return { kind, value: {} };
      }
  }
}

export function write(value: Value): Raw {
  switch (value.kind) {
    case 'title':
      return { title: value.value ? toRichTextItems(value.value) : [] };
    case 'text':
    case 'lines':
      return { rich_text: value.value ? toRichTextItems(value.value) : [] };
    case 'email':
      return { email: value.value || null };
    case 'select':
      return { select: value.value ? { name: value.value } : null };
    case 'status':
      return { status: { name: value.value } };
    case 'day':
    case 'time':
      return { date: value.value ? { start: value.value } : null };
    case 'multi':
      return { multi_select: value.value.map((name) => ({ name })) };
    case 'relation':
      return { relation: value.value.map((id) => ({ id })) };
    case 'checkbox':
      return { checkbox: value.value };
    case 'place':
      return { place: value.value };
    case 'details':
      return { rich_text: toRichTextItems(JSON.stringify(value.value)) };
  }
}

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');

/** Key order never matters, nor does the order of the two lists the site treats as sets. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical).map((item) => JSON.stringify(item)).sort();
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, canonical(item)]);
  }
  return value;
}

export function same(a: Value, b: Value): boolean {
  switch (a.kind) {
    case 'lines':
      return lines(a.value) === lines(b.value as string);
    case 'day':
      return a.value.slice(0, 10) === (b.value as string).slice(0, 10);
    case 'time':
      // Notion keeps times to the minute.
      if (!a.value || !b.value) return a.value === b.value;
      return Math.abs(Date.parse(a.value) - Date.parse(b.value as string)) < 60_000;
    case 'multi':
    case 'relation':
      return JSON.stringify([...new Set(a.value)].sort()) === JSON.stringify([...new Set(b.value as string[])].sort());
    case 'checkbox':
      return a.value === b.value;
    case 'place': {
      const other = b.value as Place | null;
      if (!a.value || !other) return a.value === other;
      return a.value.address === other.address && a.value.lat === other.lat && a.value.lon === other.lon;
    }
    case 'details': {
      // Old rows left an empty event list out.
      const withEvents = (details: unknown) => ({ eventsAttending: [], ...(details as object) });
      return JSON.stringify(canonical(withEvents(a.value))) === JSON.stringify(canonical(withEvents(b.value)));
    }
    default:
      return a.value.trim() === (b.value as string).trim();
  }
}
