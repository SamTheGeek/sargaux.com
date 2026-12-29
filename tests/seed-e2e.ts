/**
 * Makes the browser suite's database from scratch: every migration, the 🤖
 * guests and a few invented events. Playwright runs it before each run
 * (playwright.config.ts), so nothing a test leaves behind outlives the run.
 */
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { connect } from '../src/db/client';
import { events, guests, households } from '../src/db/schema';
import { E2E_DATABASE, e2eDatabaseUrl } from './backend';
import {
  TEST_GUEST_AKA,
  TEST_GUEST_FRANCE_NAME,
  TEST_GUEST_NAME,
  TEST_GUEST_PARTNER_AKA,
  TEST_GUEST_PARTNER_NAME,
} from './fixtures';

const url = e2eDatabaseUrl();
const server = new URL(url);
server.pathname = '/postgres';
const client = new pg.Client({ connectionString: server.href });
try {
  await client.connect();
} catch (error) {
  console.error('The browser tests need Postgres 18 on this machine: brew services start postgresql@18');
  throw error;
}
await client.query(`drop database if exists ${E2E_DATABASE} with (force)`);
await client.query(`create database ${E2E_DATABASE}`);
await client.end();

const { db, pool } = connect(url, 1);
await migrate(db, { migrationsFolder: './drizzle' });

const person = (name: string, rest: Partial<typeof guests.$inferInsert> = {}) => {
  const [firstName, lastName] = name.split(' ');
  return { firstName, lastName, invitationTitle: name, country: 'USA', isTest: true, invitedNyc: true, invitedFrance: true, ...rest };
};
for (const people of [
  [
    person(TEST_GUEST_NAME, { aka: [TEST_GUEST_AKA], email: 'delivered@resend.dev' }),
    person(TEST_GUEST_PARTNER_NAME, { aka: [TEST_GUEST_PARTNER_AKA] }),
  ],
  [person(TEST_GUEST_FRANCE_NAME, { country: 'FRANCE' })],
]) {
  const [household] = await db.insert(households).values({ label: people[0].invitationTitle }).returning();
  // One at a time, so the order on the form is known.
  for (const guest of people) await db.insert(guests).values({ ...guest, householdId: household.id });
}

const shown = { showOnWebsite: true, location: 'Somewhere nice' };
await db.insert(events).values([
  { ...shown, wedding: 'nyc', name: 'Museum visit', date: '2026-10-10', startTime: '11:00 AM', time: '11:00 AM', type: 'Optional' },
  { ...shown, wedding: 'nyc', name: 'Cancelled walk', date: '2026-10-10', startTime: '9:00 AM', type: 'Optional', showOnWebsite: false },
  { ...shown, wedding: 'nyc', name: 'Dinner', date: '2026-10-11', startTime: '6:00 PM', time: '6:00 PM', type: 'Core' },
  { ...shown, wedding: 'nyc', name: 'Dancing', date: '2026-10-11', startTime: '9:00 PM', time: '9:00 PM', type: 'Core' },
  { ...shown, wedding: 'france', name: 'Welcome dinner', nameFr: 'Dîner de bienvenue', date: '2027-05-28', startTime: '7:00 PM', time: '7:00 PM', type: 'Core' },
  { ...shown, wedding: 'france', name: 'Morning walk', nameFr: 'Promenade du matin', date: '2027-05-29', startTime: '10:00 AM', time: '10:00 AM', type: 'Optional' },
  { ...shown, wedding: 'france', name: 'Ceremony', nameFr: 'Cérémonie', date: '2027-05-29', startTime: '2:00 PM', time: '2:00 PM', type: 'Core' },
  { ...shown, wedding: 'france', name: 'Brunch', nameFr: 'Brunch', date: '2027-05-30', startTime: '10:00 AM', time: '10:00 AM', type: 'Core' },
]);
await pool.end();
console.log(`Made ${E2E_DATABASE} for the browser tests.`);
