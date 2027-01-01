/**
 * Editing text in /admin and seeing it on the site. The rules for what can be
 * saved belong to `site-text-db`, and signing in to `admin-access-db`.
 */
import { expect, test, type Page } from '@playwright/test';
import { closeDb, connect } from '../src/db/client';
import { suggestWords } from '../src/lib/admin/email-words';
import { loadText } from '../src/lib/admin/texts';
import { e2eDatabaseUrl, onPostgres } from './backend';
import { TEST_GUEST_NAME } from './fixtures';
import { people, signedIn } from './helpers-admin';

// The suite uses 127.0.0.1, where /admin has no sign-in.
const BASE_URL = 'http://localhost:1213';
test.use({ baseURL: BASE_URL });

/**
 * Signs one of us in on this page, and runs `setUp` with the suite's database open.
 * Each test takes a different person: a new sign-in link cancels that person's last one.
 */
async function signInAs(page: Page, who: 'sam' | 'margaux', setUp?: (adminId: string) => Promise<void>) {
  process.env.DATABASE_URL = e2eDatabaseUrl();
  const { db, pool } = connect(process.env.DATABASE_URL, 1);
  try {
    const { id } = (await people(db))[who];
    const admin = await signedIn(db, id);
    await page.context().addCookies([{ name: 'sargaux_admin', value: admin.browser.jar.get('sargaux_admin')!, url: BASE_URL }]);
    await setUp?.(id);
  } finally {
    await pool.end();
    await closeDb();
  }
}

test('an edit shows in its own language at once, and Undo puts it back', async ({ page, browser }) => {
  test.skip(!onPostgres(), 'Text is only edited on Postgres.');

  await signInAs(page, 'margaux');

  const guest = await browser.newContext({ baseURL: BASE_URL });
  const login = await guest.request.post('/api/login', { form: { name: TEST_GUEST_NAME }, headers: { Origin: BASE_URL } });
  expect(login.ok()).toBe(true);
  const faq = async (lang: string) => (await guest.request.get(`/france/faq?lang=${lang}`)).text();

  // Searching covers the text itself, in either language.
  await page.goto('/admin/text');
  await page.getByRole('searchbox').fill('getting to france: heading');
  const found = page.locator('#text-list > li:visible');
  await expect(found).toHaveCount(1);
  await expect(found).toContainText('Comment venir en France');
  await page.getByRole('searchbox').fill('wifi reseau disponible');
  await expect(found).toHaveCount(0);
  await page.getByRole('searchbox').fill('gratuitement dans tout le village');
  await found.getByRole('link').click();
  await expect(page).toHaveURL(/france\.faq\.items\.wifi\.a$/);

  const french = page.getByLabel('French', { exact: true });
  const status = page.getByLabel('The French is');
  await expect(status).toHaveValue('ready');
  await page.getByLabel('English', { exact: true }).fill('Yes, **even in the barn**. Reply by ');
  await expect(status).toHaveValue('check');
  await page.getByText('Add a date the site fills in').click();
  await page.getByRole('button', { name: 'France RSVP deadline' }).click();
  const preview = page.locator('.admin-preview[lang=en]');
  await expect(preview.locator('strong')).toHaveText('even in the barn');
  await expect(preview.locator('.admin-value')).not.toContainText('{');
  await french.fill('Oui, même dans la grange.');
  await expect(status).toHaveValue('ready');
  await page.getByRole('button', { name: 'Save' }).click();

  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  // Saved as it was shown, although it was already ready before.
  await expect(status).toHaveValue('ready');
  const english = await faq('en');
  expect(english).toContain('<strong>even in the barn</strong>');
  expect(english).not.toContain('{France RSVP deadline}');
  expect(english).not.toContain('même dans la grange');
  expect(await faq('fr')).toContain('Oui, même dans la grange.');

  await undo.click();
  await expect.poll(async () => (await faq('en')).includes('even in the barn')).toBe(false);
  expect(await faq('fr')).not.toContain('même dans la grange');
  await guest.close();
});

test('approving only that the French is ready still shows the French and its email', async ({ page }) => {
  test.skip(!onPostgres(), 'Text is only edited on Postgres.');
  let id = '';
  await signInAs(page, 'sam', async (adminId) => {
    const text = (await loadText('emails.confirmation.closingNotAttending'))!;
    ({ id } = await suggestWords(text, { fr: text.fr, frenchStatus: 'ready' }, { channel: 'claude', adminId }));
  });
  await page.goto(`/admin/email/words/${id}`);
  await expect(page.getByText('from “To check” to “Ready”')).toBeVisible();
  const words = 'Nous espérons vous voir à une autre occasion.';
  await expect(page.locator('.admin-preview[lang=fr]')).toHaveText(words);
  await expect(page.frameLocator('iframe[title="The email in French"]').getByText(words)).toBeVisible();
  // The English stays as it is, so there is nothing of it to approve.
  await expect(page.locator('iframe')).toHaveCount(1);
});
