#!/usr/bin/env -S npx tsx
/**
 * Lists file entries whose path no longer exists in the shared Wedding Docs
 * folder. Only reads, from both the database and iCloud Drive.
 *
 *   npx tsx scripts/check-file-links.ts                the database on this Mac
 *   npx tsx scripts/check-file-links.ts --to live      the live database
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isNull } from 'drizzle-orm';
import { connect } from '../src/db/client';
import { fileLinks } from '../src/db/schema';
import { missingPaths, WEDDING_DOCS } from '../src/lib/import/files';

const TARGETS = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;
const { to } = parseArgs({ options: { to: { type: 'string', default: 'local' } } }).values;
if (!Object.hasOwn(TARGETS, to)) throw new Error('Use --to local, --to test or --to live.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');
const variable = TARGETS[to as keyof typeof TARGETS];
const url = process.env[variable];
if (!url) throw new Error(`${variable} is not set.`);
if (to === 'local' && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('DATABASE_URL does not point at this Mac. Use --to test or --to live to say which one you mean.');
}
if (!existsSync(WEDDING_DOCS)) throw new Error(`Can't see the shared folder at ${WEDDING_DOCS}.`);

const { db, pool } = connect(url, 1);
try {
  const links = await db.transaction((tx) => tx.select().from(fileLinks).where(isNull(fileLinks.removedAt)), {
    accessMode: 'read only',
  });
  const withPath = links.filter((link) => link.path !== null);
  const missing = new Set(await missingPaths(WEDDING_DOCS, withPath.map((link) => link.path!)));
  for (const link of withPath.filter((item) => missing.has(item.path!))) {
    console.log(`✗ ${link.path}\n    "${link.name}", on ${link.ownerTable} ${link.ownerId}`);
  }
  console.log(`${withPath.length} paths checked, ${missing.size} missing. ${links.length - withPath.length} entries have only a link.`);
  if (missing.size) process.exitCode = 1;
} finally {
  await pool.end();
}
