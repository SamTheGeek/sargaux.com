import { test, expect, type BrowserContext, type Page, type APIRequestContext, type Locator } from '@playwright/test';
import { TEST_GUEST_NAME } from './fixtures';

const notionRequired =
  process.env.FEATURE_GLOBAL_NOTION_BACKEND !== 'true' ||
  process.env.FEATURE_NYC_RSVP_ENABLED !== 'true' ||
  process.env.FEATURE_FRANCE_RSVP_ENABLED !== 'true' ||
  !process.env.NOTION_API_KEY ||
  !process.env.NOTION_GUEST_LIST_DB ||
  !process.env.NOTION_EVENT_CATALOG_DB ||
  !process.env.NOTION_RSVP_RESPONSES_DB;

async function login(page: Page) {
  await page.goto('/');
  await page.click('#login-trigger');
  await page.fill('#name', TEST_GUEST_NAME);
  await page.press('#name', 'Enter');
  await page.waitForURL(/\/(nyc|france)$/);
}

async function loginAndNavigateToRSVP(page: Page, event: 'nyc' | 'france') {
  await login(page);
  await page.goto(`/${event}/rsvp`);
  await expect(page.locator('#rsvp-form')).toBeVisible();
}

// Every event dropdown is required (blank by default when no RSVP exists),
// so tests must pick an option before the form will submit.
async function fillEventSelections(page: Page, value: 'yes' | 'no' = 'yes') {
  const selects = page.locator('select.event-attending');
  const count = await selects.count();
  for (let i = 0; i < count; i++) {
    await selects.nth(i).selectOption(value);
  }
}

async function getAuthCookie(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies();
  const authCookie = cookies.find((cookie) => cookie.name === 'sargaux_auth')?.value;
  expect(authCookie).toBeTruthy();
  return authCookie!;
}

async function resetRSVP(request: APIRequestContext, authCookie: string, event: 'nyc' | 'france') {
  // Delete all RSVPs for this event (loop in case there are multiple from prior test runs)
  for (let i = 0; i < 10; i++) {
    const r = await request.delete(`/api/rsvp?event=${event}`, {
      headers: { Cookie: `sargaux_auth=${authCookie}`, Origin: 'http://localhost:1213' },
    });
    if (r.status() !== 200) break; // 404 = none left, stop
  }
}

test.describe('RSVP Dynamic Forms', () => {
  test.skip(notionRequired, 'Notion backend + RSVP flags are required for dynamic RSVP tests');

  test.beforeEach(async ({ context }) => {
    await context.clearCookies();
  });

  test('NYC form renders dynamic controls and updates guest status', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    const firstRow = page.locator('[data-guest-row]').first();
    const toggle = firstRow.locator('.guest-attending');
    const status = firstRow.locator('.guest-status');
    const nameInput = firstRow.locator('.guest-name');
    const toggleLabel = firstRow.locator('.guest-toggle');

    await expect(toggle).toBeEnabled();
    await expect(nameInput).toBeEnabled();

    const initialStatus = (await status.textContent())?.trim();
    await toggleLabel.click();
    await expect(status).not.toHaveText(initialStatus ?? '');
  });

  test('NYC declining every event flips the guest toggles off, and re-attending restores them', async ({
    page,
  }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    const toggles = page.locator('.guest-attending');
    const toggleCount = await toggles.count();
    expect(toggleCount).toBeGreaterThan(0);

    // Checked on a first visit, but another test may have saved a decline for this guest.
    const firstRow = page.locator('[data-guest-row]').first();
    const firstToggle = firstRow.locator('.guest-attending');
    await page.locator('select.event-attending').first().selectOption('yes');
    if (!(await firstToggle.isChecked())) await firstRow.locator('.guest-toggle').click();
    await expect(firstToggle).toBeChecked();

    // Declining every event flips every toggle off before submit.
    await fillEventSelections(page, 'no');
    for (let i = 0; i < toggleCount; i++) {
      await expect(toggles.nth(i)).not.toBeChecked();
    }
    await expect(
      page.locator('[data-guest-row]').first().locator('.guest-status')
    ).not.toHaveText('Attending');

    // Attending an event again restores the pre-decline toggle state.
    await page.locator('select.event-attending').first().selectOption('yes');
    await expect(firstToggle).toBeChecked();
  });

  test('the calendar subscribe CTA is on the NYC details and France schedule pages', async ({ page }) => {
    await login(page);

    await page.goto('/nyc/details');
    await expect(page.locator('.details-calendar-inline')).toBeVisible();

    await page.goto('/france/schedule');
    await expect(page.locator('.calendar-subscribe')).toBeVisible();
  });

  test('NYC submit sends expected payload and redirects to the confirmation page', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    let capturedPayload: any = null;
    await page.route('**/api/rsvp', async (route) => {
      capturedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, responseId: 'test-rsvp-id' }),
      });
    });

    await fillEventSelections(page);
    await page.fill('textarea[name="dietary"]', 'Vegetarian');
    await page.fill('textarea[name="message"]', 'Excited to celebrate!');
    await Promise.all([
      page.waitForURL('/nyc/rsvp/confirmed'),
      page.click('button[type="submit"]'),
    ]);

    expect(capturedPayload).toBeTruthy();
    expect(capturedPayload.event).toBe('nyc');
    expect(Array.isArray(capturedPayload.guestsAttending)).toBe(true);
    expect(capturedPayload.guestsAttending.length).toBeGreaterThan(0);
    expect(capturedPayload.dietary).toBe('Vegetarian');
    expect(capturedPayload.message).toBe('Excited to celebrate!');
    expect(capturedPayload.details).toEqual({});
  });

  test('NYC shows error message when API submission fails', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');
    await fillEventSelections(page);

    await page.route('**/api/rsvp', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Failed to submit RSVP' }),
      });
    });

    await page.click('button[type="submit"]');

    await expect(page.locator('#form-error')).toBeVisible();
  });

  // Skipped: conflicts with rsvp-api.spec.ts "GET returns null for no RSVP" test which
  // cleans up France RSVPs concurrently. Pre-fill behavior is covered by the API tests.
  test.skip('France pre-fills form and shows existing RSVP banner', async ({ page, context, request }) => {
    await login(page);
    const authCookie = await getAuthCookie(context);

    await resetRSVP(request, authCookie, 'france');

    await request.post('/api/rsvp', {
      headers: {
        'Content-Type': 'application/json',
        Cookie: `sargaux_auth=${authCookie}`,
      },
      data: {
        event: 'france',
        guestsAttending: [{ name: TEST_GUEST_NAME, attending: true }],
        eventsAttending: [],
        dietary: 'Peanut allergy',
        message: 'Can\'t wait!',
        details: {
          allergens: 'Peanut allergy',
          accommodation: 'yes',
          transport: 'no',
        },
      },
    });

    await page.goto('/france/rsvp');

    await expect(page.locator('[data-testid="existing-rsvp-banner"]')).toBeVisible();
    await expect(page.locator('textarea[name="allergens"]')).toHaveValue('Peanut allergy');
    await expect(page.locator('textarea[name="message"]')).toHaveValue('Can\'t wait!');
    await expect(page.locator('select[name="accommodation"]')).toHaveValue('yes');
    await expect(page.locator('select[name="transport"]')).toHaveValue('no');
  });

  test('France form submits France-specific details and redirects to the confirmation page', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'france');

    let capturedPayload: any = null;
    await page.route('**/api/rsvp', async (route) => {
      capturedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, responseId: 'france-rsvp-id' }),
      });
    });

    await fillEventSelections(page);
    await page.fill('textarea[name="allergens"]', 'Peanut allergy');
    await page.selectOption('select[name="accommodation"]', 'yes');
    await page.locator('label:has(input[name="stayingFriday"])').click();
    await expect(page.locator('input[name="stayingFriday"]')).not.toBeChecked();
    await page.fill('textarea[name="message"]', 'Merci!');
    await Promise.all([
      page.waitForURL('/france/rsvp/confirmed'),
      page.click('button[type="submit"]'),
    ]);

    expect(capturedPayload).toBeTruthy();
    expect(capturedPayload.event).toBe('france');
    expect(capturedPayload.dietary).toBe('Peanut allergy');
    expect(capturedPayload.details.accommodation).toBe('yes');
    expect(capturedPayload.details.allergens).toBe('Peanut allergy');
    expect(capturedPayload.details.stayingFriday).toBe(false);
    expect(capturedPayload.details.stayingSaturday).toBe(true);
  });

  test('France form shows what each person coming would pay for a room, as they choose', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'france');
    const cost = page.locator('.room-cost');
    const total = cost.locator('.room-cost-total strong');
    const toggles = page.locator('.guest-toggle');
    // Another suite may have saved an answer for this party, so set everything.
    const set = async (label: Locator, on: boolean) => {
      if ((await label.locator('input').isChecked()) !== on) await label.click();
    };
    const friday = page.locator('label:has(input[name="stayingFriday"])');
    const saturday = page.locator('label:has(input[name="stayingSaturday"])');

    await fillEventSelections(page);
    await page.selectOption('select[name="accommodation"]', 'yes');
    for (const label of [toggles.nth(0), toggles.nth(1), friday, saturday]) await set(label, true);
    await expect(cost.locator('li span:last-child')).toHaveText(['€150', '€150']);
    await expect(total).toHaveText('€300');

    await set(friday, false);
    await expect(total).toHaveText('€150');
    await set(toggles.nth(1), false);
    await expect(cost.locator('li')).toHaveCount(1);
    await expect(total).toHaveText('€75');
    await page.selectOption('select[name="accommodation"]', 'no');
    await expect(cost).toBeHidden();
  });

  // ── Email confirmation field tests ──────────────────────────────────────────

  test('NYC form shows editable email fields for each guest in the party', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    await expect(page.locator('[data-testid="group-email-input"]')).toHaveCount(
      await page.locator('[data-guest-row]').count()
    );
  });

  test('France form has send-confirmation checkbox unchecked by default', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'france');
    const checkbox = page.locator('[data-testid="send-confirmation-checkbox"]');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
  });

  // Submitting untouched also proves the checkbox defaults to unchecked.
  test('NYC payload includes sendConfirmation:false when checkbox unchecked', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    let capturedPayload: any = null;
    await page.route('**/api/rsvp', async (route) => {
      capturedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, responseId: 'test-id' }),
      });
    });

    await fillEventSelections(page);
    await Promise.all([
      page.waitForURL('/nyc/rsvp/confirmed'),
      page.click('button[type="submit"]'),
    ]);

    expect(capturedPayload.sendConfirmation).toBe(false);
    expect(Array.isArray(capturedPayload.guestEmails)).toBe(true);
    expect(capturedPayload.guestEmails.length).toBeGreaterThan(0);
  });

  test('NYC payload includes sendConfirmation:true when checkbox checked', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');

    let capturedPayload: any = null;
    await page.route('**/api/rsvp', async (route) => {
      capturedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, responseId: 'test-id' }),
      });
    });

    await fillEventSelections(page);
    await page.locator('[data-testid="send-confirmation-checkbox"]').check({ force: true });
    await Promise.all([
      page.waitForURL('/nyc/rsvp/confirmed'),
      page.click('button[type="submit"]'),
    ]);

    expect(capturedPayload.sendConfirmation).toBe(true);
  });

  test('NYC requires at least one group email', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');
    await fillEventSelections(page);

    await page.locator('[data-testid="group-email-input"]').evaluateAll((inputs) => {
      for (const input of inputs) {
        (input as HTMLInputElement).value = '';
      }
    });

    await page.click('button[type="submit"]');

    await expect(page.locator('#form-error')).toContainText('At least one email address is required.');
    await expect(page).toHaveURL(/\/nyc\/rsvp$/);
  });

  test('NYC invalid email shows field-level error state and global error', async ({ page }) => {
    await loginAndNavigateToRSVP(page, 'nyc');
    await fillEventSelections(page);

    await page.locator('[data-testid="group-email-input"]').first().fill('bad@notarealdomain.invalid');

    await page.route('**/api/rsvp', async (route) => {
      const payload = route.request().postDataJSON();
      const fieldGuestId = payload?.guestEmails?.[0]?.guestId;
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Enter a valid email address for this guest.', fieldGuestId }),
      });
    });

    await page.click('button[type="submit"]');

    await expect(page.locator('#form-error')).toBeVisible();
    await expect(page.locator('[data-testid="group-email-input"]').first()).toHaveClass(/has-error/);
    await expect(page.locator('.group-email-row').first().locator('.group-email-error')).toBeVisible();
  });
});
