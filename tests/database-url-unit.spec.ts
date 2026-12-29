/** Which database a deploy may use. */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { databaseUrl } from '../src/db/database-url';

const runtime = globalThis as { Netlify?: unknown };
test.beforeEach(() => {
  process.env.SOME_DATABASE = 'live';
  delete process.env.SOME_DATABASE_PREVIEW;
});
test.afterEach(() => {
  delete runtime.Netlify;
  delete process.env.SOME_DATABASE;
  delete process.env.SOME_DATABASE_PREVIEW;
});

test('a preview never gets the live database, even when that is the only one set', () => {
  expect(databaseUrl('SOME_DATABASE')).toBe('live');
  for (const context of ['deploy-preview', 'branch-deploy']) {
    runtime.Netlify = { context: { deploy: { context } } };
    delete process.env.SOME_DATABASE_PREVIEW;
    expect(() => databaseUrl('SOME_DATABASE')).toThrow(/SOME_DATABASE_PREVIEW is not set/);
    process.env.SOME_DATABASE_PREVIEW = 'test';
    expect(databaseUrl('SOME_DATABASE')).toBe('test');
  }
  for (const unclear of [{}, { context: null }, { context: {} }, { context: { deploy: {} } }]) {
    runtime.Netlify = unclear;
    process.env.SOME_DATABASE = 'postgresql://live.example/db?host=localhost';
    expect(() => databaseUrl('SOME_DATABASE')).toThrow(/which deploy this is/);
    process.env.SOME_DATABASE = 'postgresql://localhost:5432/db';
    expect(databaseUrl('SOME_DATABASE')).toBe('postgresql://localhost:5432/db');
    process.env.SOME_DATABASE = 'live';
  }
  runtime.Netlify = { context: { deploy: { context: 'production' } } };
  expect(databaseUrl('SOME_DATABASE')).toBe('live');
});

test('the database switch is never in netlify.toml, which scheduled functions cannot see', () => {
  expect(readFileSync('netlify.toml', 'utf8')).not.toMatch(/^\s*FEATURE_GLOBAL_POSTGRES_BACKEND/m);
});
