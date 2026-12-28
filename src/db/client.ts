/**
 * The one database connection. Server-side only.
 *
 * `DATABASE_URL` is read from `process.env` at call time: Netlify's values exist
 * only at runtime. Importing this file never connects, so the site still builds
 * and runs on Notion with no database configured.
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Database = NodePgDatabase<typeof schema>;
/** A transaction. Anything that only reads or writes should accept `Database | Tx`. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type Executor = Database | Tx;

export function connect(url: string, max = 3): { db: Database; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    // Neon sleeps when idle, so a connection may need a moment to wake it.
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
  });
  // An idle connection dropped by Neon is normal; without a listener it would crash the process.
  pool.on('error', (error) => console.warn('Idle database connection closed:', error.message));
  return { db: drizzle(pool, { schema }), pool };
}

let shared: { db: Database; pool: pg.Pool } | undefined;

export function getDb(): Database {
  if (!shared) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set. Add it to Netlify, or to .env.local for local work.');
    shared = connect(url);
  }
  return shared.db;
}

/** Tests and scripts only: lets the process exit. */
export async function closeDb(): Promise<void> {
  const open = shared;
  shared = undefined;
  await open?.pool.end();
}
