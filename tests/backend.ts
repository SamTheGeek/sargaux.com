/**
 * The guest list behind the browser suite: a throwaway Postgres database, or
 * Notion with FEATURE_GLOBAL_POSTGRES_BACKEND=false (kept for a rollback).
 */
// Functions, because playwright.config.ts sets the environment after importing this.
const { env } = process;

export const E2E_DATABASE = 'sargaux_e2e';

/** That database's address, on this machine only: the suite writes to it and starts by emptying it. */
export function e2eDatabaseUrl(server = env.TEST_POSTGRES_URL ?? 'postgresql://localhost:5432/postgres'): string {
  const url = new URL(server);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('Browser tests only run against Postgres on this machine.');
  }
  url.pathname = `/${E2E_DATABASE}`;
  return url.href;
}

export const onPostgres = () => env.FEATURE_GLOBAL_POSTGRES_BACKEND === 'true';

/** True when there is no guest list to log in to, so tests that need one are skipped. */
export const noGuestList = () =>
  !onPostgres() &&
  (env.FEATURE_GLOBAL_NOTION_BACKEND !== 'true' ||
    !env.NOTION_API_KEY ||
    !env.NOTION_GUEST_LIST_DB ||
    !env.NOTION_EVENT_CATALOG_DB ||
    !env.NOTION_RSVP_RESPONSES_DB);
