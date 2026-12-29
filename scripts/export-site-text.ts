#!/usr/bin/env -S npx tsx
/**
 * Copies the text edited in /admin into `src/content/saved-text.json`, which the
 * site uses when it can't read the database, and after a return to Notion. Only reads the database.
 *
 *   npx tsx scripts/export-site-text.ts --from live
 *   npx tsx scripts/export-site-text.ts --from test     sargaux.com-test on Neon
 *   npx tsx scripts/export-site-text.ts --from local    the database on this Mac
 */
import { existsSync, writeFileSync } from 'node:fs';
import { TEXT_ENTRIES } from '../src/content/text-names';
import type { SavedText } from '../src/content/site-text';
import { connect } from '../src/db/client';
import { siteText } from '../src/db/schema';
import { startingStatus } from '../src/lib/store/site-text';

const SOURCES = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;
const source = process.argv[process.argv.indexOf('--from') + 1];
if (!process.argv.includes('--from') || !Object.hasOwn(SOURCES, source)) throw new Error('Use --from live, --from test or --from local.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');
const name = SOURCES[source as keyof typeof SOURCES];
const url = process.env[name];
if (!url) throw new Error(`${name} is not set.`);

const { db, pool } = connect(url, 1);
try {
  const rows = new Map((await db.select().from(siteText)).map((row) => [row.key, row]));
  const saved: SavedText = {};
  for (const entry of TEXT_ENTRIES) {
    const row = rows.get(entry.key);
    if (row && (row.en !== entry.en || row.fr !== entry.fr || row.frenchStatus !== startingStatus(entry))) {
      saved[entry.key] = { en: row.en, fr: row.fr, frenchStatus: row.frenchStatus };
    }
  }
  writeFileSync('src/content/saved-text.json', `${JSON.stringify(saved, null, 2)}\n`);
  console.log(`Saved ${Object.keys(saved).length} edited texts from ${source}. Commit src/content/saved-text.json and deploy.`);
} finally {
  await pool.end();
}
