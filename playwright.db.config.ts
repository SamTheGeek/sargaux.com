import { defineConfig } from '@playwright/test';

/** Specs that need Postgres on this machine, and nothing else: no build, browser or Notion. */
export default defineConfig({
  testDir: './tests',
  testMatch: '*-db.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
});
