// @ts-check
import { defineConfig } from 'astro/config';
import netlify from '@astrojs/netlify';
import { cacheNetlify } from '@astrojs/netlify/cache';
import node from '@astrojs/node';
import { PAGES_TAG } from './src/lib/page-cache.ts';

// https://astro.build/config
const useNodeAdapter = process.env.ASTRO_ADAPTER === 'node';

/**
 * CDN cache defaults for content pages (couple, faq, details, travel, etc.).
 * These pages only vary per guest in the footer name and the header event
 * toggle, so they are cached durably at the Netlify CDN *per guest*: the
 * middleware sets `Netlify-Vary: cookie=sargaux_auth|sargaux_lang` so each
 * session cookie (and language) gets its own cache variant. This keeps the
 * login wall fully intact — an anonymous request never matches an
 * authenticated guest's cached copy.
 *
 * Netlify purges the CDN cache (including durable) on every deploy, so long
 * windows are safe. Text edited in /admin clears every page with the tag
 * (src/lib/page-cache.ts).
 */
const contentPageCache = { maxAge: 3600, swr: 86400, tags: [PAGES_TAG] };

export default defineConfig({
  output: 'server',
  adapter: useNodeAdapter ? node({ mode: 'standalone' }) : netlify(),
  // CDN cache provider is Netlify-only. Under the node adapter (local dev and
  // Playwright runs) no provider is configured, so `cache.enabled` is false,
  // routeRules are inert, and auth middleware runs on every request.
  ...(useNodeAdapter ? {} : { cache: { provider: cacheNetlify() } }),
  routeRules: {
    // NOTE: `/couple` is deliberately absent. It re-draws every photo slot on
    // each request (see src/pages/couple.astro), and a CDN-cached render freezes
    // one draw per guest for the whole window — refreshing showed the identical
    // gallery for up to an hour. Adding it here silently kills that randomness,
    // and only in production: under the node adapter used by dev and Playwright
    // no cache provider is configured, so routeRules are inert and the page
    // looks correct locally. `tests/couple-randomization.spec.ts` guards this.
    // NOTE: `/nyc/details` and `/france/schedule` are deliberately absent.
    // They embed the guest's personal calendar-subscription token (a
    // capability URL) and set `Cache-Control: private, no-store` themselves —
    // but a routeRules entry overrides page headers, so listing them here
    // re-enables CDN caching of exactly the response the page opted out of.
    '/registry': contentPageCache,
    '/nyc': contentPageCache,
    '/nyc/travel': contentPageCache,
    '/nyc/faq': contentPageCache,
    '/nyc/lookbook': contentPageCache,
    // Photo galleries render deterministically (the /nyc preview is picked at
    // sync time, not per request) and only embed stable /api/photos paths —
    // the expiring iCloud URLs are resolved by that endpoint, never cached here.
    '/nyc/photos/celebration': contentPageCache,
    '/nyc/photos/preparation': contentPageCache,
    '/nyc/photos/afterparty': contentPageCache,
    '/france': contentPageCache,
    '/france/details': contentPageCache,
    '/france/travel': contentPageCache,
    '/france/lookbook': contentPageCache,
    // NOTE: `/admin` and `/oauth` must never be listed: an entry here would
    // override the `private, no-store` that src/middleware.ts puts on them.
    // RSVP pages and confirmation pages are intentionally NOT cached: they
    // pre-fill live Notion RSVP state. /nyc/rsvp and /france/rsvp also set
    // `Cache-Control: private, no-store` themselves.
  },
  security: {
    // Off because src/middleware.ts runs the same check itself, with two OAuth
    // paths exempt (src/lib/csrf.ts). Turning this on again breaks MCP sign-in.
    checkOrigin: false,
  },
  server: {
    port: 1213
  },
  vite: {
    define: {
      // Playwright builds set ASTRO_CHECK_ORIGIN=false; every other build checks.
      __CHECK_ORIGIN__: JSON.stringify(process.env.ASTRO_CHECK_ORIGIN !== 'false'),
      // One random seed per build: `src/lib/build-shuffle.ts` uses it so the
      // France lookbook photo order changes on every build/deploy but stays
      // identical across requests (and CDN variants) within one deploy.
      __BUILD_SEED__: JSON.stringify(Math.floor(Math.random() * 2 ** 32)),
    },
  },
});
