import { defineMiddleware } from 'astro:middleware';
import { getAuthenticatedGuest, AUTH_COOKIE_NAME } from './lib/auth';
import { getPrimaryEventRoute } from './lib/event-routing';
import { loginUrlFor } from './lib/return-to';
import { eventForPath, isProtectedPath } from './lib/route-patterns';
import { isSiteEnabled, features } from './config/features';
import { exportedText, getGuestById, getSiteText } from './lib/store';
import { GALLERY_PASS_COOKIE, hasGalleryPass, isGalleryPassPath } from './lib/gallery-pass';
import { normalize } from './lib/normalize';
import { detectLocaleFromAcceptLanguage } from './lib/locale-routing';
import { strings, type Lang, type SiteStrings } from './content/strings';
import { crossSiteForbiddenResponse, isForbiddenCrossSitePost } from './lib/csrf';
import { isAdminAreaPath, setAdminAreaHeaders } from './lib/admin/headers';

/** Set by `vite.define` in astro.config.mjs. False only in Playwright builds. */
declare const __CHECK_ORIGIN__: boolean;

// Routes that require authentication are defined in src/lib/route-patterns.ts.

// Routes that are always public
const PUBLIC_ROUTES = [
  '/',
  '/api/login',
  '/api/logout',
];

// Security headers for every SSR page response (audit P1-5).
//
// Frame policy: X-Frame-Options SAMEORIGIN + CSP `frame-ancestors 'self'` are
// deliberately equivalent. X-Frame-Options is kept (rather than relying on
// frame-ancestors alone) because `frame-ancestors` is ignored in a
// Report-Only policy, so until the CSP is enforced it is the only header
// actually blocking framing.
//
// The CSP stays Report-Only: there is no `report-to`/`report-uri` endpoint,
// so violations are only visible in guests' devtools consoles. Do not switch
// to enforcement until reporting is wired up and the policy has been tuned
// against real traffic. Policy notes: `script-src`/`style-src` need
// 'unsafe-inline' (Astro inline scripts + scoped styles are used heavily);
// `img-src https:` covers Google static maps and Joy registry photos.
const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  // HSTS conventionally belongs on ALL responses (APIs included), but Netlify
  // already sends platform-level HSTS on every response, so page scope here is
  // sufficient and keeps this list on the single existing code path.
  // 180 days, no `preload` (rollback stays possible). `includeSubDomains` is
  // safe: the only subdomain is www, a Netlify auto-HTTPS 301 to the apex.
  ['Strict-Transport-Security', 'max-age=15552000; includeSubDomains'],
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()'],
  [
    'Content-Security-Policy-Report-Only',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
  ],
];

const TEXT_LIMIT_MS = 4000;

/** The site's text. Null when it can't be had soon enough: old words are better than no page. */
async function readText(): Promise<SiteStrings | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`took longer than ${TEXT_LIMIT_MS} ms`)), TEXT_LIMIT_MS);
  });
  try {
    return await Promise.race([getSiteText(), limit]);
  } catch (error) {
    console.error("Site text unavailable; using the code's:", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = context.url;

  // First, before anything reads the request. Replaces Astro's `checkOrigin`.
  if (__CHECK_ORIGIN__ && isForbiddenCrossSitePost(context.request, context.url, context.isPrerendered)) {
    return crossSiteForbiddenResponse(context.request);
  }

  // Per-guest CDN cache variants (see astro.config.mjs routeRules).
  // Cached content pages must vary on the auth cookie — this keeps the login
  // wall intact (an anonymous request never matches a guest's cached copy)
  // and lets the personalized footer/toggle stay server-rendered — and on the
  // language cookie. Applied to redirects too, so a cached 302 (e.g. the
  // unauthenticated redirect to `/`) can never be served to a logged-in
  // guest's variant. Harmless on uncached responses and under the node
  // adapter; Netlify only consults it when a response is CDN-cached.
  const withVary = (response: Response): Response => {
    if (!pathname.startsWith('/api/')) {
      // `query=lang` is required: setting a custom Netlify-Vary makes the CDN
      // stop varying on the query string, so without it `/page?lang=fr` collides
      // with the cached English variant (same cookies, since `sargaux_lang`
      // hasn't flipped yet) and is served from cache — the origin never runs, the
      // language cookie never gets set, and the switcher becomes a silent no-op.
      //
      // `language=en|fr` covers the pre-login Accept-Language guess below. It is
      // Netlify's own directive for this: the CDN parses Accept-Language (quality
      // values included) and keys on the resolved language, so there are exactly
      // two variants — varying on the raw header instead would shatter the cache,
      // and `header=` refuses Accept-Language for that reason. Without this, the
      // first visitor to warm a cold page would pin their language for everyone.
      //
      // `query=next` is required for the same reason: the login page's language
      // switcher is server-rendered from `Astro.url` and deliberately preserves
      // `?next=` (so a French guest who switches language keeps the deep link
      // they followed). That puts the value in the HTML, so without varying on
      // it the first anonymous visitor to warm `/` would pin *their*
      // destination into every other guest's language links. The variant count
      // stays small — `next` only ever appears on `/`, and only ever holds one
      // of the handful of protected page paths.
      response.headers.set(
        'Netlify-Vary',
        `query=lang|next,language=en|fr,cookie=sargaux_auth|sargaux_lang|${GALLERY_PASS_COOKIE}`
      );

      // Security headers (audit P1-5). These must be set here, not in
      // netlify.toml: Netlify [[headers]] rules apply only to statically-served
      // files, never to function responses — and under the Netlify adapter every
      // SSR page (i.e. the whole site) is a function response. Applied to
      // redirects too, mirroring Netlify-Vary above.
      for (const [name, value] of SECURITY_HEADERS) {
        response.headers.set(name, value);
      }
    }
    // Admin pages and endpoints check the admin session themselves. What they
    // share is never being cached, indexed or framed.
    if (isAdminAreaPath(pathname)) setAdminAreaHeaders(response.headers);
    return response;
  };
  context.locals.strings = strings;
  const withCacheVary = async (): Promise<Response> => {
    if (pathname.startsWith('/api/') || pathname === '/mcp' || isAdminAreaPath(pathname)) return withVary(await next());
    const text = await readText();
    context.locals.strings = text ?? exportedText();
    const response = await next();
    // A page with the wrong words must not be kept for the next hour.
    if (!text && context.cache.enabled) context.cache.set(false);
    return withVary(response);
  };

  // Language detection (runs for all routes, gated by i18n feature flag)
  if (features.global.i18n) {
    const langParam = context.url.searchParams.get('lang');
    if (langParam === 'fr' || langParam === 'en') {
      context.locals.lang = langParam as Lang;
      context.cookies.set('sargaux_lang', langParam, {
        path: '/',
        maxAge: 60 * 60 * 24 * 365, // 1 year
        httpOnly: false,
        sameSite: 'lax',
      });
    } else {
      const cookieLang = context.cookies.get('sargaux_lang')?.value;
      if (cookieLang === 'fr' || cookieLang === 'en') {
        context.locals.lang = cookieLang as Lang;
      } else {
        // Nothing chosen yet — guess from the browser. This is the only signal
        // available before login, and it replaces an unconditional 'en' that
        // showed the login page in English to French guests.
        //
        // Deliberately does NOT set the cookie: `sargaux_lang` means "this
        // language was chosen", by `?lang=` or by login (which prefers the
        // guest's Notion `Country` — a stronger signal than a browser locale).
        // Writing a detected value here would let a guess outrank the record,
        // and would put a Set-Cookie on responses the CDN caches.
        context.locals.lang = detectLocaleFromAcceptLanguage(
          context.request.headers.get('accept-language')
        );
      }
    }
  } else {
    context.locals.lang = 'en';
  }

  // Master switch: if site not enabled, only allow homepage and static assets
  if (!isSiteEnabled()) {
    if (pathname === '/' || pathname.startsWith('/_') || pathname.includes('.')) {
      return withCacheVary();
    }
    // Redirect everything else to homepage (temporary redirect)
    return withVary(context.redirect('/', 302));
  }

  // Check if route is public
  const isPublic = PUBLIC_ROUTES.some(route => pathname === route);
  if (isPublic) {
    return withCacheVary();
  }

  // Check if route is protected
  const isProtected = isProtectedPath(pathname);
  if (!isProtected) {
    return withCacheVary();
  }

  // Check authentication
  const auth = getAuthenticatedGuest(context.cookies);

  // Gallery pass (QR code on the mailed photo cards): no session, but the
  // event page and the gallery pages open, as an NYC-only visitor with no
  // name. Everything else, including every link on those pages that leads
  // elsewhere, falls through to the login redirect below. The pass cookie is
  // in Netlify-Vary above, so this variant never shares a cache entry with the
  // anonymous redirect. See src/lib/gallery-pass.ts.
  if (!auth && features.nyc.photoGallery && isGalleryPassPath(pathname) && hasGalleryPass(context.cookies)) {
    context.locals.eventInvitations = ['nyc'];
    context.locals.country = null;
    return withCacheVary();
  }

  if (!auth) {
    // Redirect to homepage for login, carrying the requested page so login can
    // land them there instead of on their default event route. Only this
    // branch does so: the three redirects below delete the session cookie and
    // are repair paths, where re-aiming a guest at a page they were just
    // refused is noise rather than help.
    return withVary(context.redirect(loginUrlFor(pathname, context.url.search)));
  }

  // Resolve event invitations (and country) from the live Notion record, not
  // the session cookie — the cookie lives 90 days and can go stale if the
  // Notion record changes. getGuestById is served from the in-memory/blob
  // guest cache (15-min TTL), so this does not add a Notion round-trip to
  // every page load. The cookie value is only a fallback for the
  // hardcoded-guest-list mode and for transient Notion failures.
  //
  // Also bind cookie display name ↔ live Notion record: a forged session
  // with a stolen calendar notionId + arbitrary guest name must fail closed.
  let eventInvitations = auth.eventInvitations;
  let country = auth.country;
  if (auth.notionId && (features.global.notionBackend || features.global.postgresBackend)) {
    try {
      const record = await getGuestById(auth.notionId);
      if (record) {
        if (normalize(auth.guest) !== record.normalizedName) {
          // Delete the cookie, don't just redirect: the homepage trusts any
          // HMAC-valid cookie and redirects to the primary event route, so a
          // stale-but-signed session (e.g. the guest's name was edited in
          // Notion after login) would otherwise ping-pong `/` ↔ `/nyc` forever
          // ("too many redirects"). Clearing it lands the guest on the login
          // page, self-repairing every affected device on its next visit.
          // The signature verified, so this is a genuine record mismatch — not
          // a transient config failure like a missing SESSION_HMAC_SECRET.
          console.warn('Session guest/notionId mismatch — clearing session cookie');
          context.cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
          return withVary(context.redirect('/'));
        }
        // Empty invitations are intentional descope (guest left in Notion with
        // Event Invitations cleared). Do NOT invent both — that would reopen
        // the event sites. Clear the session and send them to the login page
        // instead of 302-looping between event routes (primary with an empty
        // list falls through to /france, which then redirects to primary…).
        if (record.eventInvitations.length === 0) {
          console.warn(
            `Guest ${auth.notionId} has no event invitations — clearing session (descoped)`
          );
          context.cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
          return withVary(context.redirect('/'));
        }
        eventInvitations = record.eventInvitations;
        country = record.country ?? null;
      } else if (features.global.postgresBackend) {
        // Postgres never returns a removed guest, and answers this only from a
        // complete guest list, so nothing here is a passing failure. Without
        // this the cookie's own copy of the invitations would keep working.
        console.warn(`Guest ${auth.notionId} no longer exists — clearing session`);
        context.cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
        return withVary(context.redirect('/'));
      }
    } catch (error) {
      console.error('Live invitation lookup failed, falling back to session cookie:', error);
    }
  }

  // Add guest info to locals for use in pages
  context.locals.guest = auth.guest;
  context.locals.eventInvitations = eventInvitations;
  context.locals.country = country;
  if (auth.notionId) {
    context.locals.guestId = auth.notionId;
  }

  // Cookie-only / Notion-unavailable path: an empty invitation list still
  // must not enter the event-route redirect loop below.
  if (eventInvitations.length === 0) {
    console.warn('Session has no event invitations — clearing session');
    context.cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
    return withVary(context.redirect('/'));
  }

  // No registry redirect here on purpose. French-side guests are steered to
  // MilleMercis by every link in the UI (getRegistryLink), so the only way one
  // reaches /registry is by typing or bookmarking it — a deliberate request for
  // the Joy page, which we serve rather than bounce.

  const invitedToNyc = eventInvitations.includes('nyc');
  const invitedToFrance = eventInvitations.includes('france');
  const primaryEventRoute = getPrimaryEventRoute(eventInvitations);

  // Event-level route access control
  const event = eventForPath(pathname);
  if (event === 'nyc' && !invitedToNyc) {
    return withVary(context.redirect(primaryEventRoute, 302));
  }

  if (event === 'france' && !invitedToFrance) {
    return withVary(context.redirect(primaryEventRoute, 302));
  }

  return withCacheVary();
});
