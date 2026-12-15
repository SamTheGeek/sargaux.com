import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { TEST_GUEST_NAME, TEST_GUEST_PARTNER_NAME } from './fixtures';

const weddingSiteEnabled = process.env.FEATURE_GLOBAL_WEDDING_SITE_ENABLED === 'true';

async function login(page: Page) {
  await page.goto('/');
  await page.click('#login-trigger');
  await page.fill('#name', TEST_GUEST_NAME);
  await page.press('#name', 'Enter');
  await page.waitForURL(/\/(nyc|france)$/);
}

// ── 1. Back links ─────────────────────────────────────────────────────────────

test.describe('Back links ("Wedding home")', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for back-link tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    await login(page);
  });

  test.afterAll(async () => {
    await context.close();
  });

  const subPages: Array<{ path: string; selector: string }> = [
    // NYC pages — hero uses .details-back, RSVP uses .back-link
    { path: '/nyc/details',  selector: '.details-back' },
    { path: '/nyc/travel',   selector: '.details-back' },
    { path: '/nyc/lookbook', selector: '.details-back' },
    { path: '/nyc/rsvp',     selector: '.back-link'    },
    // France pages — all use .back-link in the header nav
    { path: '/france/details',  selector: '.back-link' },
    { path: '/france/travel',   selector: '.back-link' },
    { path: '/france/lookbook', selector: '.back-link' },
    { path: '/france/rsvp',     selector: '.back-link' },
    { path: '/france/schedule', selector: '.back-link' },
  ];

  for (const { path, selector } of subPages) {
    test(`${path} shows "← Wedding home" back link`, async () => {
      await page.goto(path);
      const backLink = page.locator(selector).first();
      await expect(backLink).toBeVisible();
      await expect(backLink).toContainText('← Wedding home');
    });
  }
});

// ── 2. NYC Travel page — hotels section ───────────────────────────────────────

test.describe('NYC Travel page — hotels section', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for travel page tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    await login(page);
    await page.goto('/nyc/travel');
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('"Book now" link for Arlo Williamsburg is visible and has an href', async () => {
    const arloRow = page.locator('.nyc-info-row').filter({ hasText: /Arlo Williamsburg/i });
    const bookNow = arloRow.getByRole('link', { name: /Book now/i });
    await expect(bookNow).toBeVisible();
    const href = await bookNow.getAttribute('href');
    expect(href).toBeTruthy();
    expect(href).toContain('synxis.com');
  });

  test('Wythe Hotel is visible by default', async () => {
    test.skip(process.env.FEATURE_NYC_WYTHE_SOLD_OUT === 'true', 'Wythe is marked sold out — hotel is expected to be hidden');
    await expect(page.locator('.nyc-info-key', { hasText: 'Wythe Hotel' })).toBeVisible();
  });
});

// ── 3. RSVP preview mode ──────────────────────────────────────────────────────

const rsvpPreviewEnabled =
  process.env.FEATURE_NYC_RSVP_PREVIEW === 'true' &&
  process.env.FEATURE_GLOBAL_NOTION_BACKEND !== 'true';

test.describe('RSVP preview mode — NYC', () => {
  test.skip(!rsvpPreviewEnabled, 'RSVP preview mode requires FEATURE_NYC_RSVP_PREVIEW=true and Notion backend off');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    await login(page);
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('NYC RSVP form renders with mock data (not the notion-required error card)', async () => {
    await page.goto('/nyc/rsvp');
    await expect(page.locator('[data-testid="notion-required"]')).not.toBeVisible();
    await expect(page.locator('#rsvp-form')).toBeVisible();
  });

  test('NYC RSVP has at least one [data-guest-row]', async () => {
    await page.goto('/nyc/rsvp');
    const count = await page.locator('[data-guest-row]').count();
    expect(count).toBeGreaterThan(0);
  });

  test('NYC RSVP guest names include the synthetic test party', async () => {
    await page.goto('/nyc/rsvp');
    const nameInputs = page.locator('[data-guest-row] .guest-name');
    const values = await nameInputs.evaluateAll((inputs) =>
      inputs.map((el) => (el as HTMLInputElement).value)
    );
    expect(values).toContain(TEST_GUEST_NAME);
    expect(values).toContain(TEST_GUEST_PARTNER_NAME);
  });

  test('NYC RSVP renders an attendance dropdown per event with a blank default option', async () => {
    await page.goto('/nyc/rsvp');
    const selects = page.locator('select.event-attending');
    const count = await selects.count();
    expect(count).toBeGreaterThan(0);
    const placeholder = selects.first().locator('option').first();
    await expect(placeholder).toHaveAttribute('value', '');
    await expect(placeholder).toBeDisabled();
  });

  test('NYC RSVP shows an inline error and blocks submission when an event has no selection', async () => {
    await page.goto('/nyc/rsvp');
    const firstSelect = page.locator('select.event-attending').first();
    await firstSelect.evaluate((el) => {
      (el as HTMLSelectElement).value = '';
    });
    await page.click('button[type="submit"]');
    const firstError = page.locator('.event-row-error').first();
    await expect(firstError).toBeVisible();
    await expect(firstSelect).toHaveClass(/has-error/);
    await expect(page).toHaveURL(/\/nyc\/rsvp$/);
    // Choosing a value clears the error state
    await firstSelect.selectOption('yes');
    await expect(firstError).toBeHidden();
    await expect(firstSelect).not.toHaveClass(/has-error/);
  });

  test('NYC RSVP submit button switches to Regretfully Decline when every event is declined', async () => {
    await page.goto('/nyc/rsvp');
    const selects = page.locator('select.event-attending');
    const count = await selects.count();
    for (let i = 0; i < count; i++) {
      await selects.nth(i).selectOption('no');
    }
    await expect(page.locator('button[type="submit"] .btn-label')).toHaveText('Regretfully Decline');
    await selects.first().selectOption('yes');
    await expect(page.locator('button[type="submit"] .btn-label')).not.toHaveText('Regretfully Decline');
  });

  test('France RSVP form also renders with mock data', async () => {
    await page.goto('/france/rsvp');
    await expect(page.locator('[data-testid="notion-required"]')).not.toBeVisible();
    await expect(page.locator('#rsvp-form')).toBeVisible();
  });

  test('France RSVP accommodation dropdown requires an active choice', async () => {
    await page.goto('/france/rsvp');
    const accommodation = page.locator('select[name="accommodation"]');
    const placeholder = accommodation.locator('option').first();
    await expect(placeholder).toHaveAttribute('value', '');
    await expect(placeholder).toBeDisabled();
    await accommodation.evaluate((el) => {
      (el as HTMLSelectElement).value = '';
    });
    await page.click('button[type="submit"]');
    const error = page.locator('.accommodation-error');
    await expect(error).toBeVisible();
    await expect(accommodation).toHaveClass(/has-error/);
    await expect(page).toHaveURL(/\/france\/rsvp$/);
    // Any active choice — including "I'm not sure yet" — clears the error
    await accommodation.selectOption('unsure');
    await expect(error).toBeHidden();
    await expect(accommodation).not.toHaveClass(/has-error/);
  });

  test('France RSVP nights picker reveals for a room request, both nights checked', async () => {
    await page.goto('/france/rsvp');
    const accommodation = page.locator('select[name="accommodation"]');
    const panel = page.locator('.accommodation-nights');
    const friday = page.locator('input[name="stayingFriday"]');
    const saturday = page.locator('input[name="stayingSaturday"]');

    await accommodation.selectOption('no');
    await expect(panel).toHaveAttribute('data-open', 'false');
    await expect(panel).toHaveJSProperty('inert', true);
    await expect(friday).toBeHidden();

    await accommodation.selectOption('yes');
    await expect(panel).toHaveAttribute('data-open', 'true');
    await expect(panel).toHaveJSProperty('inert', false);
    await expect(friday).toBeVisible();
    await expect(friday).toBeChecked();
    await expect(saturday).toBeChecked();

    // Laid out side by side, not stacked. Both boxes are read in one frame
    // (and polled) because the panel is still animating open.
    await expect
      .poll(() =>
        panel.evaluate((el) => {
          const [a, b] = Array.from(el.querySelectorAll('input[type="checkbox"]')).map((input) =>
            input.getBoundingClientRect()
          );
          return Math.abs(a.top - b.top) < 4 && b.left > a.right;
        })
      )
      .toBe(true);

    // A room with no nights is rejected client-side. The native inputs are
    // visually hidden behind the custom box, so click the labels like a guest.
    const fridayLabel = page.locator('label:has(input[name="stayingFriday"])');
    const saturdayLabel = page.locator('label:has(input[name="stayingSaturday"])');
    await fridayLabel.click();
    await saturdayLabel.click();
    await expect(friday).not.toBeChecked();
    await expect(saturday).not.toBeChecked();
    await page.click('button[type="submit"]');
    const error = page.locator('.nights-error');
    await expect(error).toBeVisible();
    await expect(page).toHaveURL(/\/france\/rsvp$/);
    await saturdayLabel.click();
    await expect(saturday).toBeChecked();
    await expect(error).toBeHidden();
  });
});

// ── 4. Lookbook pages — disc-as-O heading ─────────────────────────────────────

test.describe('Lookbook pages — disc-as-O heading', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for lookbook disc tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    await login(page);
  });

  test.afterAll(async () => {
    await context.close();
  });

  // The heading's "O" is the event disc. What matters is how it reads: the
  // disc is as tall as the capitals beside it and sits on their line. How the
  // markup achieves that (ghost letter, absolute positioning) is free to change.
  for (const { event, disc } of [
    { event: 'nyc', disc: '.nyc-disc' },
    { event: 'france', disc: '.lookbook-disc' },
  ]) {
    test(`/${event}/lookbook: the disc stands in for the O at cap height, on the cap line`, async () => {
      await page.goto(`/${event}/lookbook`);
      const { discHeight, discMidY, capHeight, capMidY } = await page.evaluate((discSelector) => {
        const discEl = document.querySelector(`h1 .lookbook-disc-slot ${discSelector}`) as HTMLElement;
        const h1 = document.querySelector('.lookbook-heading') as HTMLElement;
        const capSpan = Array.from(h1.querySelectorAll('span[aria-hidden="true"]'))
          .find((el) => (el as HTMLElement).textContent?.trim()) as HTMLElement;
        const discRect = discEl.getBoundingClientRect();
        const capRect = capSpan.getBoundingClientRect();

        // Canvas metrics give the glyph's real cap height, not the line box's.
        const ctx = document.createElement('canvas').getContext('2d')!;
        const style = window.getComputedStyle(h1);
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const metrics = ctx.measureText('L');
        const measured = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;

        return {
          discHeight: discRect.height,
          discMidY: discRect.top + discRect.height / 2,
          capHeight: measured > 0 ? measured : capRect.height,
          capMidY: capRect.top + capRect.height / 2,
        };
      }, disc);

      expect(discHeight).toBeGreaterThan(0);
      expect(discHeight).toBeGreaterThanOrEqual(capHeight * 0.9);
      expect(Math.abs(discMidY - capMidY)).toBeLessThanOrEqual(8);
    });
  }
});

// ── 5. NYC mobile layout — no horizontal scroll, sticky header ───────────────

test.describe('NYC mobile layout', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for NYC mobile layout tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    page = await context.newPage();
    await login(page);
    await page.goto('/nyc');
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('the page cannot scroll sideways', async () => {
    // The skyline deliberately bleeds past both edges, so scrollWidth exceeds
    // clientWidth by design; what must hold is that nothing can scroll there.
    const scrollX = await page.evaluate(() => {
      window.scrollTo(200, 0);
      const x = window.scrollX;
      window.scrollTo(0, 0);
      return x;
    });
    expect(scrollX).toBe(0);
    // iOS Safari can still pan sideways by touch, which headless Chromium can't
    // exercise, so the gesture lock is checked directly.
    expect(await page.evaluate(() => getComputedStyle(document.body).touchAction)).toBe('pan-y');
  });

  test('header remains at top of viewport after scrolling', async () => {
    // Scroll well past the fixed hero text into the skyline section
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.waitForTimeout(100); // let scroll settle

    const headerTop = await page.locator('.site-header').evaluate(
      (el) => el.getBoundingClientRect().top
    );
    // Allow a few pixels for border/subpixel rendering
    expect(headerTop).toBeGreaterThanOrEqual(-2);
    expect(headerTop).toBeLessThanOrEqual(2);
  });
});

// ── 7. Registry page ──────────────────────────────────────────────────────────

test.describe('Registry page', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for registry tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    await login(page);
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('links out to the Joy registry', async () => {
    await page.goto('/registry');
    // Rendered from live Joy data (item/fund cards) or the fallback card —
    // both must link to the Joy-hosted registry.
    const joyLink = page.locator('a[href*="withjoy.com"]').first();
    await expect(joyLink).toBeVisible();
    await expect(joyLink).toHaveAttribute('href', /withjoy\.com\/.+\/registry/);
    // An empty registry still renders that link, so also require content:
    // item/fund cards, or the fallback card when Joy is unset or unreachable.
    const cards = await page.locator('.registry-card').count();
    const fallback = await page.locator('.registry-fallback').count();
    expect(cards > 0 || fallback === 1, `cards=${cards} fallback=${fallback}`).toBe(true);
  });

  test('NYC index shows a Registry strip link', async () => {
    await page.goto('/nyc');
    const link = page.locator('.nyc-strip-link[href="/registry"]');
    await expect(link).toBeVisible();
    // Internal registry: same-tab navigation, no external modifier
    await expect(link).not.toHaveAttribute('target', '_blank');
    await expect(link).not.toHaveClass(/nyc-strip-link--external/);
  });

  test('France index shows a Registry strip link', async () => {
    await page.goto('/france');
    const link = page.locator('.strip-link[href="/registry"]');
    await expect(link).toBeVisible();
    await expect(link).not.toHaveAttribute('target', '_blank');
    await expect(link).not.toHaveClass(/strip-link--external/);
  });
});

// ── 8. Registry for French-side guests ────────────────────────────────────────
// French-side guests (Country = FRANCE / UNITED KINGDOM) get the external
// MilleMercis registry instead of the native Joy page in every UI link, but a
// direct visit to /registry is still served natively. The middleware reads
// country from the session cookie when no Notion lookup is possible, so a
// hand-built cookie exercises the branch without Notion data.

const MILLEMERCIS_URL = 'https://www.millemercismariage.com/sargaux/liste.html';

test.describe('Registry for French-side guests', () => {
  test.skip(!weddingSiteEnabled, 'Wedding site must be enabled for registry tests');
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    // Session cookie with country=FRANCE and no notionId — middleware falls
    // back to the cookie's country instead of a live Notion lookup.
    const { createSessionToken } = await import('../src/lib/auth');
    const token = createSessionToken('Riley Dubois', undefined, ['nyc', 'france'], 'FRANCE');
    // Host must match the baseURL in playwright.config.ts (port 1213 is sacred)
    await context.addCookies([
      { name: 'sargaux_auth', value: token, url: 'http://127.0.0.1:1213' },
    ]);
    page = await context.newPage();
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('NYC index Registry row links out to MilleMercis in a new tab', async () => {
    await page.goto('/nyc');
    const link = page.locator(`.nyc-strip-link[href="${MILLEMERCIS_URL}"]`);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener');
    await expect(link).toHaveClass(/nyc-strip-link--external/);
  });

  test('France index Registry row links out to MilleMercis in a new tab', async () => {
    await page.goto('/france');
    const link = page.locator(`.strip-link[href="${MILLEMERCIS_URL}"]`);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener');
    await expect(link).toHaveClass(/strip-link--external/);
  });

  test('direct /registry visit serves the Joy page instead of redirecting', async () => {
    // Every link in the UI already points a French-side guest at MilleMercis,
    // so reaching /registry is deliberate — serve it rather than bounce them.
    const response = await context.request.get('/registry', { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()['location']).toBeUndefined();
  });
});
