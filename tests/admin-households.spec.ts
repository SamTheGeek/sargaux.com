/**
 * The windows that ask about envelope lines and addresses, in a real browser. What a
 * split or merge then stores is tested in `household-address-db.spec.ts`.
 */
import { randomBytes } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test as base, type Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { connect, type Database } from '../src/db/client';
import { admins, adminSessions, guests, households, passkeys } from '../src/db/schema';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { hashToken, newToken } from '../src/lib/admin/tokens';
import { e2eDatabaseUrl, onPostgres } from './backend';

const test = base.extend<{ db: Database; admin: Page }>({
  baseURL: LOCAL_SITE.origin,
  actionTimeout: 10_000,
  db: async ({}, use) => {
    const { db, pool } = connect(e2eDatabaseUrl(), 1);
    await use(db);
    await pool.end();
  },
  // Signing in with a passkey is tested in `admin-security.spec.ts`.
  admin: async ({ db, page, context }, use) => {
    const [admin] = await db.insert(admins).values({ name: 'Tester', role: 'owner', webauthnUserId: new Uint8Array(randomBytes(32)) }).returning();
    const passkeyId = newToken();
    await db.insert(passkeys).values({ id: passkeyId, adminId: admin.id, rpId: LOCAL_SITE.rpId, publicKey: new Uint8Array(1), label: 'Test', deviceType: 'singleDevice', backedUp: false });
    const token = newToken();
    await db.insert(adminSessions).values({ adminId: admin.id, passkeyId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000) });
    await context.addCookies([{ name: 'sargaux_admin', value: token, url: LOCAL_SITE.origin }]);
    await use(page);
  },
});
test.skip(!onPostgres(), 'The admin site needs Postgres.');

async function home(db: Database, surname: string, names: string[], rest: Partial<typeof households.$inferInsert>) {
  const [household] = await db.insert(households).values({ label: `${surname} ${randomBytes(3).toString('hex')}`, ...rest }).returning();
  await db.insert(guests).values(names.map((firstName) => ({ firstName, lastName: surname, householdId: household.id, isTest: true })));
  return household;
}
const stored = async (db: Database, id: string) => (await db.select().from(households).where(eq(households.id, id)))[0];
const violations = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations;

test('a split asks for both lines, and Cancel changes nothing', async ({ db, admin }) => {
  const { id } = await home(db, 'Quillon', ['Ada', 'Bo', 'Kit'], { envelopeNames: ['Ada & Bo & Kit Quillon'], mailingAddress: '1 Rue Inventée' });
  await admin.goto(`/admin/households/${id}`);
  const open = async () => {
    await admin.getByLabel('Kit Quillon').check();
    await admin.getByRole('button', { name: 'Move them to their own household' }).click();
  };
  await open();
  const dialog = admin.getByRole('dialog');
  await expect(dialog.getByLabel('For the people who stay')).toHaveValue('Ada & Bo Quillon');
  await expect(dialog).toContainText('same mailing address');
  expect(await violations(admin)).toEqual([]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect((await stored(db, id)).envelopeNames).toEqual(['Ada & Bo & Kit Quillon']);

  await admin.getByRole('button', { name: 'Move them to their own household' }).click();
  await dialog.getByLabel('For the people who move out').fill('Dr. Kit Quillon');
  await admin.keyboard.press('Enter');
  await expect(admin.locator('#admin-flash')).toContainText('Done.');
  const [kit] = await db.select().from(guests).where(eq(guests.lastName, 'Quillon')).then((rows) => rows.filter((row) => row.firstName === 'Kit'));
  expect((await stored(db, kit.householdId)).envelopeNames).toEqual(['Dr. Kit Quillon', 'Ada & Bo & Kit Quillon']);
});

test('a merge shows old lines beside the new one, and needs an address before it goes on', async ({ db, admin }) => {
  const one = await home(db, 'Marlowe', ['Ada'], { envelopeNames: ['Ms. Ada Marlowe'], mailingAddress: '1 Rue Inventée' });
  const two = await home(db, 'Valence', ['Kit'], { envelopeNames: ['Kit Valence'], mailingAddress: '5 Elm Street' });
  await admin.goto(`/admin/households/${one.id}`);
  await admin.getByLabel('Household to bring into this one').selectOption(two.id);
  await admin.getByRole('button', { name: 'Merge into this household' }).click();
  const dialog = admin.getByRole('dialog');
  const fresh = dialog.getByRole('radio', { name: /^Ada Marlowe & Kit Valence/ });
  const old = dialog.getByRole('radio', { name: /^Ms\. Ada Marlowe/ });
  await expect(fresh).toBeChecked();
  const side = async () => ({ old: (await old.boundingBox())!, fresh: (await fresh.boundingBox())! });
  const wide = await side();
  expect(wide.old.x).toBeLessThan(wide.fresh.x);
  expect(await violations(admin)).toEqual([]);

  // On a phone one goes under the other, and nothing is cut off sideways.
  await admin.setViewportSize({ width: 375, height: 700 });
  const narrow = await side();
  expect(narrow.old.y).toBeLessThan(narrow.fresh.y);
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

  await dialog.getByRole('button', { name: 'Merge' }).click();
  await expect(dialog).toBeVisible();
  expect((await stored(db, two.id)).removedAt).toBeNull();

  // The rest by keyboard: another line, then an address.
  await fresh.focus();
  await admin.keyboard.press('ArrowUp');
  await expect(dialog.getByRole('radio', { name: /^Kit Valence/ })).toBeChecked();
  await admin.keyboard.press('Tab');
  await admin.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('radio', { name: /^5 Elm Street/ })).toBeChecked();
  await admin.keyboard.press('Enter');
  await expect(admin.locator('#admin-flash')).toContainText('Done.');
  expect(await stored(db, one.id)).toMatchObject({ envelopeNames: ['Kit Valence', 'Ms. Ada Marlowe'], mailingAddress: '5 Elm Street' });
});

test('a line that no longer fits is listed, and can be worked out again', async ({ db, admin }) => {
  const { id } = await home(db, 'Fournelle', ['Odile'], { envelopeNames: ['Odile & Basile Fournelle'] });
  await admin.goto('/admin/households');
  await admin.getByText('Envelope lines to check').click();
  await admin.getByRole('link', { name: 'Odile & Basile Fournelle' }).click();
  await admin.getByRole('button', { name: 'Use on new envelopes' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Continue' }).click();
  await expect(admin.locator('#admin-flash')).toContainText('Saved.');
  expect((await stored(db, id)).envelopeNames).toEqual(['Odile Fournelle', 'Odile & Basile Fournelle']);
});
