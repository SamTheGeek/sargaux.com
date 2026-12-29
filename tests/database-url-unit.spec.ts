/** Which database a deploy may use. Netlify's deploy contexts choose the address. */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { databaseUrl } from '../src/db/database-url';

test('a deploy without its own address stops, and does not use another one', () => {
  expect(() => databaseUrl('SOME_UNSET_DATABASE')).toThrow(/SOME_UNSET_DATABASE is not set for this deploy/);
});

test('database settings are never in netlify.toml, which is public and which functions cannot see', () => {
  expect(readFileSync('netlify.toml', 'utf8')).not.toMatch(/^\s*(FEATURE_GLOBAL_POSTGRES_BACKEND|DATABASE_URL)/m);
});
