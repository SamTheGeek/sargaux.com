import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { CROSS_SITE_POST_PATHS, crossSiteForbiddenResponse, isForbiddenCrossSitePost } from '../src/lib/csrf';

/**
 * Our check against Astro's own, over every combination of what it looks at.
 * Astro doesn't export its version, so it is loaded by file path.
 */
const astro = await import(
  join(import.meta.dirname, '../node_modules/astro/dist/core/app/origin-check.js')
);

const METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'];
const TYPES = [
  null, 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain;charset=UTF-8',
  'Application/X-WWW-Form-Urlencoded', 'application/json', 'application/json; x=text/plain', 'image/png',
];
const ORIGINS = [null, '', 'null', 'https://sargaux.com', 'http://sargaux.com', 'https://sargaux.com.evil.example'];
const FETCH_SITES = [null, '', 'same-origin', 'none', 'same-site', 'cross-site', 'nonsense'];

function* requests(path: string) {
  const url = new URL(path, 'https://sargaux.com');
  for (const method of METHODS) for (const type of TYPES) for (const origin of ORIGINS) for (const site of FETCH_SITES) {
    const headers = new Headers();
    if (type !== null) headers.set('content-type', type);
    if (origin !== null) headers.set('origin', origin);
    if (site !== null) headers.set('sec-fetch-site', site);
    yield { url, request: new Request(url, { method, headers }) };
  }
}

test('every other path refuses exactly what Astro refused', async () => {
  let refused = 0;
  for (const path of [
    '/api/rsvp', '/api/login', '/api/admin/send-email', '/api/admin/auth/sign-in', '/oauth/authorize', '/oauth/register',
    // Near misses of the two exempt paths.
    '/oauth/token/', '/oauth/token/x', '/oauth/tokens', '/OAUTH/token', '/oauth//token', '/oauth/token%2F', '/x/oauth/token',
  ]) {
    for (const { url, request } of requests(path)) {
      for (const prerendered of [false, true]) {
        const ours = isForbiddenCrossSitePost(request, url, prerendered);
        const theirs = astro.isForbiddenCrossOriginRequest(request, url, prerendered);
        if (ours !== theirs) {
          expect(ours, `${path} ${request.method} ${JSON.stringify([...request.headers])}`).toBe(theirs);
        }
        if (ours) refused++;
      }
    }
  }
  expect(refused).toBeGreaterThan(1000);
});

test('the refusal itself is unchanged', async () => {
  const request = new Request('https://sargaux.com/api/rsvp', { method: 'POST' });
  const [ours, theirs] = [crossSiteForbiddenResponse(request), astro.createCrossOriginForbiddenResponse(request)];
  expect(ours.status).toBe(theirs.status);
  expect(await ours.text()).toBe(await theirs.text());
});

test('only POST to the two OAuth paths is exempt', () => {
  expect([...CROSS_SITE_POST_PATHS]).toEqual(['/oauth/token', '/oauth/revoke']);
  for (const path of CROSS_SITE_POST_PATHS) {
    for (const { url, request } of requests(path)) {
      const expected = request.method === 'POST' ? false : astro.isForbiddenCrossOriginRequest(request, url, false);
      expect(isForbiddenCrossSitePost(request, url)).toBe(expected);
    }
  }
});

test('the check runs first in middleware, and only the Playwright build can turn it off', () => {
  // Needs source checks: the browser suite's own build has it off.
  const middleware = readFileSync(join(import.meta.dirname, '../src/middleware.ts'), 'utf8');
  const body = middleware.slice(middleware.indexOf('export const onRequest'));
  const check = body.indexOf('if (__CHECK_ORIGIN__ && isForbiddenCrossSitePost(');
  expect(check).toBeGreaterThan(0);
  expect(check).toBeLessThan(body.indexOf('next('));
  expect(check).toBeLessThan(body.indexOf('context.cookies'));
  const config = readFileSync(join(import.meta.dirname, '../astro.config.mjs'), 'utf8');
  expect(config).toContain("__CHECK_ORIGIN__: JSON.stringify(process.env.ASTRO_CHECK_ORIGIN !== 'false')");
  expect(readFileSync(join(import.meta.dirname, '../netlify.toml'), 'utf8')).not.toContain('ASTRO_CHECK_ORIGIN');
});
