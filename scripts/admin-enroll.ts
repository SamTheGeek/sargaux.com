#!/usr/bin/env -S npx tsx
/**
 * Creates the two admins if they don't exist yet, and prints a one-time link
 * for each to add a passkey. Also the way back in if both are locked out.
 *
 *   npx tsx scripts/admin-enroll.ts                 the database in DATABASE_URL, only if it is on this Mac
 *   npx tsx scripts/admin-enroll.ts --to test       sargaux-test on Neon; links use ADMIN_PREVIEW_HOST
 *   npx tsx scripts/admin-enroll.ts --to live       the live database; links use sargaux.com
 *   … --only sam                                    just one person's link
 *
 * Whoever opens a link becomes an admin. Send it privately, and never paste the
 * output anywhere. A new link cancels that person's earlier unused one.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { connect } from '../src/db/client';
import { ENROLLMENT_MINUTES, createEnrollmentLink, ensureAdmins } from '../src/lib/admin/enrollment';
import { LIVE_SITE, LOCAL_SITE, previewSite } from '../src/lib/admin/site';

const TARGETS = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;

const { values } = parseArgs({ options: { to: { type: 'string', default: 'local' }, only: { type: 'string' } } });
const target = values.to;
if (!(target in TARGETS)) throw new Error('Use --to local, --to test or --to live.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const name = TARGETS[target as keyof typeof TARGETS];
const url = process.env[name];
if (!url) throw new Error(`${name} is not set.`);
const host = new URL(url).hostname;
if (target === 'local' && host !== 'localhost' && host !== '127.0.0.1') {
  throw new Error('DATABASE_URL does not point at this Mac. Use --to test or --to live to say which one you mean.');
}
const site = target === 'live' ? LIVE_SITE : target === 'test' ? previewSite() : LOCAL_SITE;
if (!site) throw new Error('Set ADMIN_PREVIEW_HOST to the preview hostname the links should use.');

const { db, pool } = connect(url, 1);
try {
  const people = (await ensureAdmins(db)).filter(
    (person) => !values.only || person.name.toLowerCase() === values.only.toLowerCase()
  );
  if (people.length === 0) throw new Error('Nobody matches. Use --only sam or --only margaux.');
  console.log(`Each link works once, for ${ENROLLMENT_MINUTES} minutes, and only adds a passkey.\n`);
  for (const person of people) {
    console.log(`${person.name}: ${(await createEnrollmentLink(db, site, person.id, null))?.link}`);
    if (!person.guestId) {
      console.log('  No matching guest row, so signing in here will not also sign in to the guest site.');
    }
  }
} finally {
  await pool.end();
}
