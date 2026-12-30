import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { e2eDatabaseUrl } from './tests/backend';
import { UNIT_SPECS } from './tests/unit-specs';

function loadDotEnvLocal(): void {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, 'utf8').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) continue;

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

loadDotEnvLocal();

/**
 * Resolve a pre-installed Chromium when running in a managed cloud/CI image
 * (e.g. Claude Code on the web), which ships a browser under
 * PLAYWRIGHT_BROWSERS_PATH whose build number may not match this
 * @playwright/test version. Pointing executablePath straight at it avoids a
 * `playwright install` download (blocked in those sandboxes). Returns undefined
 * on local machines (e.g. a dev Mac) so the normal managed-browser flow is used.
 */
function resolvePreinstalledChromium(): string | undefined {
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!browsersPath) return undefined;
  const candidate = path.join(browsersPath, 'chromium');
  return fs.existsSync(candidate) ? candidate : undefined;
}

const preinstalledChromium = resolvePreinstalledChromium();

/**
 * Suites that mutate a shared synthetic Guest List record (currently just the
 * RSVP name write-back, which renames a guest and restores them). Split into
 * their own project so they run after everything else — see `projects` below.
 */
const MUTATING_SPEC = /\.mutating\.spec\.ts$/;

/**
 * CI runs the pure unit specs in their own fast job (`playwright.unit.config.ts`,
 * no build or browser), so its e2e job sets SKIP_UNIT_SPECS=1 to not run them
 * twice. Locally they stay in, so `npm test` is still the full suite.
 */
const unitSpecIgnore = process.env.SKIP_UNIT_SPECS ? UNIT_SPECS : [];

// Ensure session signing works for hand-built cookies in unit/e2e helpers
if (!process.env.SESSION_HMAC_SECRET) {
  process.env.SESSION_HMAC_SECRET = 'test-session-hmac-secret-for-playwright';
}
if (!process.env.CALENDAR_HMAC_SECRET) {
  process.env.CALENDAR_HMAC_SECRET = 'test-calendar-hmac-secret-for-playwright';
}

// The server below always has the site on. Specs read this too, and skip without it.
process.env.FEATURE_GLOBAL_WEDDING_SITE_ENABLED = 'true';

// The suite runs on a throwaway Postgres database that tests/seed-e2e.ts makes at
// the start of every run. FEATURE_GLOBAL_POSTGRES_BACKEND=false runs it on Notion.
process.env.FEATURE_GLOBAL_POSTGRES_BACKEND ??= 'true';
const onPostgres = process.env.FEATURE_GLOBAL_POSTGRES_BACKEND === 'true';
if (onPostgres) {
  process.env.DATABASE_URL = e2eDatabaseUrl();
  // Nothing in a Postgres run may reach Notion, not even by accident.
  for (const name of ['NOTION_API_KEY', 'NOTION_GUEST_LIST_DB', 'NOTION_EVENT_CATALOG_DB', 'NOTION_RSVP_RESPONSES_DB']) {
    process.env[name] = '';
  }
}

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Public-repo GitHub-hosted runners have 4 vCPUs. Suites that must not
  // parallelize declare `mode: 'serial'` themselves (rsvp-api, security RSVP
  // hardening); env-mutating unit specs are safe because each worker is its
  // own process. The performance workflow pins --workers=1 on the CLI since
  // its tests assert wall-clock thresholds.
  workers: process.env.CI ? 4 : undefined,
  // CI uploads the HTML report as an artifact; locally the `html` reporter
  // serves a report server after any failure and blocks the terminal, so use
  // the plain list reporter (run `npx playwright show-report` when wanted).
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }]]
    : [['list']],
  use: {
    baseURL: 'http://127.0.0.1:1213',
    trace: 'on-first-retry',
  },
  expect: {
    timeout: 15000,
  },
  projects: [
    {
      name: 'chromium',
      // The mutating suite is excluded here and runs as its own project below
      // Database specs need local Postgres and run with `npm run test:db`.
      testIgnore: [MUTATING_SPEC, '**/*-db.spec.ts', ...unitSpecIgnore],
      use: {
        ...devices['Desktop Chrome'],
        ...(preinstalledChromium
          ? { launchOptions: { executablePath: preinstalledChromium } }
          : {}),
      },
    },
    {
      // Renames a synthetic guest and restores them. `dependencies` makes this
      // run only once every other test has finished: several suites assert on
      // that guest's name, files run in parallel, and a rename window of even a
      // few seconds would flake them. Nothing may be added here that other
      // suites don't already tolerate running last.
      name: 'mutating',
      testMatch: MUTATING_SPEC,
      dependencies: ['chromium'],
      use: {
        ...devices['Desktop Chrome'],
        ...(preinstalledChromium
          ? { launchOptions: { executablePath: preinstalledChromium } }
          : {}),
      },
    },
  ],
  webServer: {
    command: `${onPostgres ? 'npx tsx tests/seed-e2e.ts && ' : ''}npm run build && node ./dist/server/entry.mjs`,
    url: 'http://127.0.0.1:1213',
    reuseExistingServer: false,
    timeout: 120000,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '1213',
      ASTRO_ADAPTER: 'node',
      ASTRO_CHECK_ORIGIN: 'false',
      RATE_LIMIT_DISABLED: 'true',
      // Use the in-memory ICS store instead of Netlify Blobs — the built server
      // runs outside the Netlify runtime, so getStore() would otherwise throw
      // MissingBlobsEnvironmentError during post-RSVP ICS regeneration.
      CALENDAR_TEST_MODE: 'true',
      // A test RSVP must never send a push, even on a Mac that has the key.
      PROWL_API_KEY: '',
      // Turns the address check on. `admin-address.spec.ts` answers for the server, so Google is never called.
      GOOGLE_ADDRESS_KEY: 'not-a-real-key',
      RESEND_ADMIN_SECRET: process.env.RESEND_ADMIN_SECRET ?? 'test-secret-not-set',
      SESSION_HMAC_SECRET:
        process.env.SESSION_HMAC_SECRET ?? 'test-session-hmac-secret-for-playwright',
      CALENDAR_HMAC_SECRET:
        process.env.CALENDAR_HMAC_SECRET ?? 'test-calendar-hmac-secret-for-playwright',
      FEATURE_GLOBAL_WEDDING_SITE_ENABLED: 'true',
      // The whole suite logs in as the synthetic 🤖 guests, which production
      // and deploy previews refuse. Never add this to netlify.toml.
      FEATURE_GLOBAL_TEST_GUEST_LOGIN: 'true',
      FEATURE_GLOBAL_I18N: process.env.FEATURE_GLOBAL_I18N ?? 'true',
      FEATURE_GLOBAL_NOTION_BACKEND:
        process.env.FEATURE_GLOBAL_NOTION_BACKEND ?? String(!onPostgres),
      FEATURE_GLOBAL_RSVP_DELETE_ENABLED:
        process.env.FEATURE_GLOBAL_RSVP_DELETE_ENABLED ?? 'true',
      FEATURE_GLOBAL_ENVELOPE_LOGIN:
        process.env.FEATURE_GLOBAL_ENVELOPE_LOGIN ?? 'true',
      FEATURE_NYC_RSVP_ENABLED: process.env.FEATURE_NYC_RSVP_ENABLED ?? 'true',
      FEATURE_FRANCE_RSVP_ENABLED:
        process.env.FEATURE_FRANCE_RSVP_ENABLED ?? 'true',
      FEATURE_FRANCE_ROOM_COST: process.env.FEATURE_FRANCE_ROOM_COST ?? 'true',
      FEATURE_REGISTRY_ENABLED: process.env.FEATURE_REGISTRY_ENABLED ?? 'true',
      FEATURE_NYC_PHOTO_GALLERY: process.env.FEATURE_NYC_PHOTO_GALLERY ?? 'true',
      // The RSVP lock follows the gallery flag by default, but the RSVP suites
      // exercise the NYC form and API, so keep it open for them.
      FEATURE_NYC_RSVP_LOCKED: process.env.FEATURE_NYC_RSVP_LOCKED ?? 'false',
      // Fixture photo gallery + placeholder images, so the gallery tests don't
      // depend on iCloud or on what the committed manifests currently hold.
      PHOTOS_TEST_FIXTURE: 'true',
    },
  },
});
