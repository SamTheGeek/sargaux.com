#!/usr/bin/env -S npx tsx
/**
 * Applies the migrations in `drizzle/`.
 *
 *   npm run db:migrate                 the database in DATABASE_URL, only if it is on this Mac
 *   npm run db:migrate -- --to test    sargaux-test on Neon
 *   npm run db:migrate -- --to live    the live database
 */
import { existsSync } from 'node:fs';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connect } from '../src/db/client';

const TARGETS = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;

const flagAt = process.argv.indexOf('--to');
const target = flagAt === -1 ? 'local' : process.argv[flagAt + 1];
if (!(target in TARGETS)) throw new Error('Use --to local, --to test or --to live.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const name = TARGETS[target as keyof typeof TARGETS];
const url = process.env[name];
if (!url) throw new Error(`${name} is not set.`);
const host = new URL(url).hostname;
if (target === 'local' && host !== 'localhost' && host !== '127.0.0.1') {
  throw new Error('DATABASE_URL does not point at this Mac. Use --to test or --to live to say which one you mean.');
}

const { db, pool } = connect(url, 1);
try {
  await migrate(db, { migrationsFolder: './drizzle' });
  console.log(`Migrations applied to ${target} (${new URL(url).pathname.slice(1)}).`);
} finally {
  await pool.end();
}
