/**
 * The Security page in a real browser: passkeys, the clipboard and new tabs,
 * which the `*-db` specs can't reach. Who may do what is tested there.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { connect } from '../src/db/client';
import { adminSessions, guests, households } from '../src/db/schema';
import { createEnrollmentLink, ensureAdmins } from '../src/lib/admin/enrollment';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { e2eDatabaseUrl, onPostgres } from './backend';

// Passkeys belong to one address, and this is the one the site accepts them on.
test.use({ baseURL: LOCAL_SITE.origin });

/** Stands in for Touch ID. Each tab needs its own. */
async function addAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

test('one-time links are copied and never shown, and adding your own passkey needs none', async ({ page, context }) => {
  test.skip(!onPostgres(), 'The admin site needs Postgres.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { db, pool } = connect(e2eDatabaseUrl(), 1);
  try {
    const [household] = await db.insert(households).values({ label: 'Odile Fournel' }).returning();
    await db.insert(guests).values({ firstName: 'Odile', lastName: 'Fournel', aka: ['Bitsy', 'Cœur'], householdId: household.id });
    const [sam] = await ensureAdmins(db);
    const enrollment = await createEnrollmentLink(db, LOCAL_SITE, sam.id, null);

    await addAuthenticator(page);
    await page.goto(enrollment!.link);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeHidden();
    await page.getByRole('button', { name: 'Add passkey' }).click();
    await page.getByRole('link', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: 'Use passkey' }).click();
    await expect(page.getByRole('navigation', { name: 'Admin' })).toBeAttached();
    await page.goto('/admin/security');

    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    const link = /^http:\/\/localhost:1213\/admin\/enroll#[\w-]{43}$/;

    // The partner's link: made and copied in one press, even when the passkey is asked for first.
    await db.update(adminSessions).set({ verifiedAt: new Date(0) });
    await page.getByRole('button', { name: 'Copy link for Margaux' }).click();
    await expect(page.locator('#passkey-status')).toContainText('Link copied. It works once, for 15 minutes.');
    const partnerLink = await copied();
    expect(partnerLink).toMatch(link);

    // A guest: found while typing, by any name they go by.
    const row = page.locator('#candidate-list > li', { hasText: 'Odile Fournel' });
    const search = page.getByLabel('Find a guest to add');
    await expect(row).toBeHidden();
    await search.pressSequentially('b');
    await expect(row).toBeHidden();
    await search.pressSequentially('its');
    await expect(row).toBeVisible();
    await search.fill('coeur');
    await expect(row).toBeVisible();
    page.on('dialog', (dialog) => dialog.accept());
    await row.getByRole('button', { name: 'Give access' }).click();
    await row.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.locator('#viewer-status')).toContainText('Link copied. It works once, for 24 hours.');
    const guestLink = await copied();
    expect(guestLink).toMatch(link);
    expect(guestLink).not.toBe(partnerLink);
    expect(await page.content()).not.toContain('/admin/enroll#');
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    // The link is gone after leaving the page.
    await page.reload();
    await search.fill('odile');
    await expect(row).toContainText('Has access');

    // My own: straight to the page that adds it, in a new tab.
    const [tab] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Add my passkey' }).click()]);
    await addAuthenticator(tab);
    await expect(tab.getByText('This adds a passkey for Sam.')).toBeVisible();
    await tab.getByLabel('Name this passkey').fill('Second key');
    await tab.getByRole('button', { name: 'Add passkey' }).click();
    await tab.getByRole('link', { name: 'Back to Security' }).click();
    await expect(tab.getByText('Sam: Second key')).toBeVisible();
  } finally {
    await pool.end();
  }
});
