/**
 * Netlify Blobs stores made with `getStore` are shared by every deploy of the
 * site, so a preview writing to `guest-cache` or `ics` would replace what live
 * guests see. Only production uses the plain names; everything else gets a
 * separate `-preview` store.
 *
 * The deploy context has to come from the request: Netlify gives functions only
 * `URL`, `SITE_NAME` and `SITE_ID` at runtime, not `CONTEXT`, and variables from
 * `netlify.toml` never reach them. `Netlify.context` is set by Netlify's runtime
 * for every function request, scheduled functions included, so call this while
 * handling one and never at module load.
 *
 * An unknown context counts as a preview. Being wrong that way costs a rebuilt
 * cache; being wrong the other way overwrites live data.
 */
export function blobStoreName(name: string): string {
  const netlify = (globalThis as { Netlify?: { context?: { deploy?: { context?: string } } | null } }).Netlify;
  return netlify?.context?.deploy?.context === 'production' ? name : `${name}-preview`;
}
