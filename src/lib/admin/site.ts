/**
 * The hostnames the admin area works on. Passkeys, cookies, links and OAuth
 * addresses all come from this list, never from a request's Host header: a
 * request for any other host simply has no admin area.
 */

export interface Site {
  /** Exact origin, no trailing slash. Also the OAuth issuer. */
  origin: string;
  /** The hostname passkeys belong to. */
  rpId: string;
  /** False only on localhost, which has no HTTPS. */
  secure: boolean;
}

export const LIVE_SITE: Site = { origin: 'https://sargaux.com', rpId: 'sargaux.com', secure: true };
export const LOCAL_SITE: Site = { origin: 'http://localhost:1213', rpId: 'localhost', secure: false };

/** `ADMIN_PREVIEW_HOST`: the one fixed preview address, such as `admin--sargaux.netlify.app`. */
export function previewSite(host = process.env.ADMIN_PREVIEW_HOST): Site | null {
  if (!host) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    console.error('ADMIN_PREVIEW_HOST must be a bare lowercase hostname. Ignoring it.');
    return null;
  }
  return { origin: `https://${host}`, rpId: host, secure: true };
}

export function siteFor(url: URL): Site | null {
  // Netlify Functions run on Lambda, where nothing legitimate arrives as localhost.
  const local = process.env.AWS_LAMBDA_FUNCTION_NAME ? null : LOCAL_SITE;
  return [LIVE_SITE, previewSite(), local].find((site) => site?.origin === url.origin) ?? null;
}
