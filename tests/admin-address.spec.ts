/**
 * The window that asks about an address, in a real browser. The server's answer is made up
 * here; how it is worked out is tested in `address-check-unit.spec.ts`.
 */
import type { Locator, Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { guests, households } from '../src/db/schema';
import type { Database } from '../src/db/client';
import type { AddressCheck, TypedAddress } from '../src/lib/admin/address-check';
import { onPostgres } from './backend';
import { expect, test, violations } from './helpers-admin-browser';

test.skip(!onPostgres(), 'The admin site needs Postgres.');

async function open(db: Database, admin: Page, answers: AddressCheck[], mailingAddress: string | null = null) {
  const [{ id }] = await db.insert(households).values({ label: 'Address test', mailingAddress }).returning();
  await db.insert(guests).values({ firstName: 'Ada', lastName: 'Tarn', householdId: id, isTest: true });
  const asked: TypedAddress[] = [];
  await admin.route('**/api/admin/address-check', (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: answers.shift() });
  });
  await admin.goto(`/admin/households/${id}`);
  const stored = async () => {
    const [{ mailingAddress, apartment, addressChecked }] = await db.select().from(households).where(eq(households.id, id));
    return [mailingAddress, apartment, addressChecked];
  };
  const type = async (address: string) => {
    await admin.getByLabel('Mailing address').fill(address);
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
  };
  return { asked, stored, type, dialog: admin.locator('[data-address-dialog]'), saved: () => expect(admin.locator('#admin-flash')).toContainText('Saved.') };
}

const TYPED = '1 Rue Inventé, 75000 Paris, FRANCE';
const RIGHT = '1 Rue Inventée, 75000 Paris, FRANCE';
const correction: AddressCheck = { result: 'ask', suggestion: { address: RIGHT, apartment: '' } };

test('a correction is shown beside what was typed, and saved only when chosen', async ({ db, admin }) => {
  const { stored, type, dialog, saved } = await open(db, admin, [correction, correction, correction]);
  await type(TYPED);
  await expect(dialog.locator('del')).toHaveText('Inventé,');
  await expect(dialog.locator('ins')).toHaveText('Inventée,');
  await expect(dialog).toContainText('Google Maps');
  expect(await violations(admin)).toEqual([]);
  await admin.setViewportSize({ width: 320, height: 700 });
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

  // Going back to edit keeps what was typed and saves nothing.
  await dialog.getByRole('button', { name: 'Edit' }).click();
  await expect(admin.getByLabel('Mailing address')).toBeFocused();
  await expect(admin.getByLabel('Mailing address')).toHaveValue(TYPED);
  expect(await stored()).toEqual([null, null, null]);

  await type(TYPED);
  await dialog.getByRole('button', { name: 'Keep as typed' }).click();
  await saved();
  expect(await stored()).toEqual([TYPED, null, 'kept as typed']);
  await expect(admin.getByText('You kept the address as typed')).toBeVisible();

  await admin.getByRole('button', { name: 'Check address' }).click();
  await dialog.getByRole('button', { name: 'Use suggested' }).click();
  await expect(admin.getByText('The address has been checked.')).toBeVisible();
  expect(await stored()).toEqual([RIGHT, null, 'confirmed']);
});

test('a missing apartment can be added with Enter, and is checked again', async ({ db, admin }) => {
  const { asked, stored, type, dialog, saved } = await open(db, admin, [{ result: 'ask', apartment: 'missing' }, { result: 'fine' }]);
  await type(RIGHT);
  await dialog.getByLabel('Apartment').fill('4B');
  expect(await violations(admin)).toEqual([]);
  // All three buttons stay inside the window on a phone.
  await admin.setViewportSize({ width: 320, height: 700 });
  const edge = async (node: Locator) => (await node.boundingBox())!;
  const [last, input] = [await edge(dialog.getByRole('button', { name: 'Use this' })), await edge(dialog.getByLabel('Apartment'))];
  expect(last.x + last.width).toBeLessThanOrEqual(input.x + input.width + 1);
  await admin.keyboard.press('Enter');
  await saved();
  expect(asked).toEqual([{ address: RIGHT, apartment: '' }, { address: RIGHT, apartment: '4B' }]);
  expect(await stored()).toEqual([RIGHT, '4B', 'confirmed']);
});

test('an address nobody knows says why, and can be saved anyway', async ({ db, admin }) => {
  const { stored, type, dialog, saved } = await open(db, admin, [{ result: 'not-found', problems: ['It is missing the house number.'] }]);
  await type(TYPED);
  await expect(dialog).toContainText('It is missing the house number.');
  expect(await violations(admin)).toEqual([]);
  await dialog.getByRole('button', { name: 'Save anyway' }).click();
  await saved();
  expect(await stored()).toEqual([TYPED, null, 'kept as typed']);
});

test('the real endpoint lets an address it can’t check through, and says so', async ({ db, admin }) => {
  const { stored, type, saved } = await open(db, admin, []);
  await admin.unroute('**/api/admin/address-check');
  // Not covered by Google, so the server answers by itself.
  await type('1 Avenue Inventée, 98000, MONACO');
  await saved();
  await expect(admin.locator('#admin-flash')).toContainText('can’t check addresses in Monaco');
  expect(await stored()).toEqual(['1 Avenue Inventée, 98000, MONACO', null, null]);
  await expect(admin.getByText('The address hasn’t been checked.')).toBeVisible();
});

test('changing anything else asks nothing', async ({ db, admin }) => {
  const { asked, saved } = await open(db, admin, [], RIGHT);
  await admin.getByLabel('Label').fill('Address test, renamed');
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await saved();
  expect(asked).toEqual([]);
});

test('only a signed-in admin can use it', async ({ request }) => {
  const response = await request.post('/api/admin/address-check', { data: { address: RIGHT }, headers: { Origin: 'http://localhost:1213' } });
  expect(response.status()).toBe(401);
});
