/**
 * A throwaway Postgres database per test worker, with every migration applied.
 *
 *   import { test, expect } from './helpers-db';
 *   test('…', async ({ db }) => { … });
 *
 * `db` is empty at the start of each test. Name these specs `*-db.spec.ts` and
 * run them with `npm run test:db`. They use only Postgres on this machine:
 * the helper refuses any other host, so it can never touch Neon.
 */
import { randomBytes } from 'node:crypto';
import { test as base } from '@playwright/test';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { closeDb, connect, type Database } from '../src/db/client';

export const SERVER = process.env.TEST_POSTGRES_URL ?? 'postgresql://localhost:5432/postgres';
if (!['localhost', '127.0.0.1'].includes(new URL(SERVER).hostname)) {
  throw new Error('Database tests only run against Postgres on this machine.');
}

export async function onServer(statement: string) {
  const client = new pg.Client({ connectionString: SERVER });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export const test = base.extend<{ db: Database }, { workerDb: Database }>({
  workerDb: [
    async ({}, use) => {
      const name = `sargaux_test_${randomBytes(6).toString('hex')}`;
      await onServer(`create database ${name}`);
      const url = new URL(SERVER);
      url.pathname = `/${name}`;
      const { db, pool } = connect(url.href);
      const previous = process.env.DATABASE_URL;
      try {
        await migrate(db, { migrationsFolder: './drizzle' });
        // Code under test that calls getDb() gets this database too.
        process.env.DATABASE_URL = url.href;
        await use(db);
      } finally {
        if (previous === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previous;
        await closeDb();
        await pool.end();
        await onServer(`drop database if exists ${name} with (force)`);
      }
    },
    { scope: 'worker' },
  ],
  db: async ({ workerDb }, use) => {
    const { rows } = await workerDb.execute<{ names: string }>(
      sql`select string_agg(format('%I', tablename), ', ') as names from pg_tables where schemaname = 'public'`
    );
    await workerDb.execute(sql.raw(`truncate ${rows[0].names} restart identity cascade`));
    await use(workerDb);
  },
});

export { expect } from '@playwright/test';
