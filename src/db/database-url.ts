/**
 * The address of a database, from the setting called `name`.
 *
 * A preview deploy never reads the live setting: it needs its own,
 * `<name>_PREVIEW`, and fails without one. So a value set for every Netlify
 * context by mistake can't let a preview change real RSVPs.
 *
 * Netlify gives the deploy context only while a request is handled, so call this
 * then. If Netlify is there but doesn't say which deploy it is, this throws. A
 * database on this machine is always allowed: `astro dev` imitates Netlify, and no
 * deploy can reach one.
 */
export function databaseUrl(name: string): string {
  const { Netlify } = globalThis as { Netlify?: { context?: { deploy?: { context?: string } } | null } };
  const deploy = Netlify?.context?.deploy?.context;
  const main = process.env[name];
  if (main && isLocal(main)) return main;
  if (Netlify && !deploy) throw new Error(`${name} was read outside a request, or Netlify did not say which deploy this is.`);
  const setting = deploy && deploy !== 'production' ? `${name}_PREVIEW` : name;
  const url = process.env[setting];
  if (!url) throw new Error(`${setting} is not set. Add it to Netlify, or DATABASE_URL to .env.local for local work.`);
  return url;
}

const isLocal = (url: string): boolean => URL.canParse(url) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
