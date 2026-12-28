import { test, expect } from '@playwright/test';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../src/db/schema';

const exported: unknown[] = Object.values(schema);
const tables = exported
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table));

test('every data table has a notes column, and only the listed ones go without', () => {
  const without = tables
    .filter((table) => !table.columns.some((column) => column.name === 'notes'))
    .map((table) => table.name);
  expect(without.sort()).toEqual([...schema.NO_NOTES_TABLES].sort());
});
