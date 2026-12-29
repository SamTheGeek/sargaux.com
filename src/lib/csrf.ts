/**
 * The cross-site form check, moved here from Astro so two OAuth endpoints can
 * be exempt. Astro's own check is all-or-nothing (`security.checkOrigin`), and
 * OAuth's token and revoke calls are by design form posts from other sites.
 *
 * The rules are Astro's, line for line. `tests/csrf-unit.spec.ts` runs both
 * versions over the same requests, so an Astro upgrade that changes its rules
 * fails that test instead of quietly leaving this copy behind.
 */

/**
 * Exact paths, never prefixes. Both ignore cookies entirely: what they accept
 * is a secret in the body, so a forged cross-site post gains nothing.
 */
export const CROSS_SITE_POST_PATHS: ReadonlySet<string> = new Set(['/oauth/token', '/oauth/revoke']);

const FORM_CONTENT_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'];
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

export function isForbiddenCrossSitePost(request: Request, url: URL, isPrerendered = false): boolean {
  if (isPrerendered || SAFE_METHODS.includes(request.method)) return false;
  if (request.method === 'POST' && CROSS_SITE_POST_PATHS.has(url.pathname)) return false;

  const contentType = request.headers.get('content-type');
  if (contentType && !FORM_CONTENT_TYPES.some((type) => contentType.toLowerCase().includes(type))) return false;

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'none';

  const origin = request.headers.get('origin');
  return origin !== null && origin !== '' && origin !== url.origin;
}

export function crossSiteForbiddenResponse(request: Request): Response {
  return new Response(`Cross-site ${request.method} form submissions are forbidden`, { status: 403 });
}
