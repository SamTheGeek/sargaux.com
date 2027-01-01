import { expect, test } from '@playwright/test';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { days, events, guests, households, rsvpAnswers, rsvpEventChoices, rsvpSubmissions } from '../src/db/schema';
import { DAY_FIELDS, EVENT_FIELDS, GUEST_FIELDS, HOUSEHOLD_FIELDS, LINKED_COLUMNS, SKIPPED_COLUMNS } from '../scripts/lib/copy-back';
import { notionApi } from '../scripts/lib/notion-api';

const RULES: Record<string, Record<string, { from: string[]; value: (row: never) => unknown }>> = {
  guests: GUEST_FIELDS,
  households: HOUSEHOLD_FIELDS,
  events: EVENT_FIELDS,
  days: DAY_FIELDS,
};

for (const table of [households, guests, days, events, rsvpSubmissions, rsvpAnswers, rsvpEventChoices]) {
  const name = getTableName(table);
  test(`rollback: every ${name} column is copied back or skipped with a reason`, () => {
    const direct = Object.values(RULES[name] ?? {}).flatMap((rule) => rule.from);
    const copied = new Set([...direct, ...Object.keys(LINKED_COLUMNS[name] ?? {})]);
    const skipped = Object.entries(SKIPPED_COLUMNS[name] ?? {});

    expect(
      [...copied, ...skipped.map(([column]) => column)].sort(),
      'Update scripts/lib/copy-back.ts: map the column to Notion, or list it in SKIPPED_COLUMNS with the reason'
    ).toEqual(Object.keys(getTableColumns(table)).sort());
    for (const [column, reason] of skipped) expect(reason.length, column).toBeGreaterThan(20);
  });
}

test('rollback: a mapping reads exactly the columns it declares', () => {
  // Every optional branch open, so each rule touches all of its columns.
  const full: Record<string, unknown> = {
    showOnWebsite: true, invitedNyc: true, invitedFrance: true, mailingAddress: '1 Rue Inventée',
    mailingPlace: { lat: 1, lon: 2, address: '1 Rue Inventée' }, wedding: 'nyc',
    aka: [], envelopeNames: [], groups: [], giftFor: [],
  };
  for (const rules of Object.values(RULES)) {
    for (const [property, rule] of Object.entries(rules)) {
      const read = new Set<string>();
      rule.value(new Proxy(full, { get: (row, column: string) => (read.add(column), row[column]) }) as never);
      expect([...read].sort(), property).toEqual([...rule.from].sort());
    }
  }
});

test('Notion requests are spaced out, retried when safe, and never repeated for a new page', async () => {
  const waits: number[] = [];
  const answers = [
    new Response('{}', { status: 429, headers: { 'retry-after': '7' } }),
    new Response('{}', { status: 502 }),
    Response.json({ id: 'done' }),
    new Response('{}', { status: 502 }),
  ];
  const paths: string[] = [];
  const api = notionApi('key', {
    fetch: async (url) => (paths.push(String(url)), answers.shift()!),
    sleep: async (ms) => void waits.push(ms),
  });

  await api.updatePage('page', { archived: true });
  expect(paths).toHaveLength(3);
  expect(waits).toContain(7000);
  // Nothing really sleeps here, so the third request's slot is two gaps away.
  expect(waits.filter((ms) => ms < 1000).at(-1)).toBeGreaterThan(700);

  await expect(api.createPage('database', {})).rejects.toThrow(/may exist anyway/);
  expect(paths).toHaveLength(4);
});
