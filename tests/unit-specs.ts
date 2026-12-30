/**
 * Specs that import `src/` modules directly and never touch the server or a
 * browser. They run in two places:
 *
 *  - `playwright.unit.config.ts` (`npm run test:unit`): no webServer, no
 *    browser, no secrets — the fast CI gate.
 *  - the main config, so a local `npm test` still runs everything. CI's e2e job
 *    sets `SKIP_UNIT_SPECS=1` to avoid running them a second time.
 *
 * A spec belongs here only if it needs neither `page`, `request`, nor
 * Notion/network access. Add new `*-unit.spec.ts` files to this list.
 */
export const UNIT_SPECS = [
  'address-check-unit',
  'admin-screens-unit',
  'auth-unit',
  'budget-unit',
  'db-schema-unit',
  'calendar-unit',
  'csrf-unit',
  'database-url-unit',
  'copy-back-unit',
  'email-unit',
  'envelope-line-unit',
  'envelope-login-unit',
  'event-catalog-unit',
  'event-routing',
  'gallery-pass-unit',
  'guest-name-unit',
  'import-unit',
  'locale-routing',
  'login-geo-unit',
  'mcp-unit',
  'notion-rsvp',
  'nyc-photos-unit',
  'oauth-unit',
  'photo-originals-unit',
  'prowl-unit',
  'rate-limit-unit',
  'registry-routing',
  'return-to-unit',
  'route-patterns-unit',
  'rsvp-attendance-unit',
  'rsvp-body-unit',
  'rsvp-maintenance-unit',
  'rsvp-split-unit',
  'site-text-unit',
  'snapshot-cache-unit',
  'test-suite-hygiene-unit',
  'thank-you-ideas-unit',
].map((name) => `${name}.spec.ts`);
